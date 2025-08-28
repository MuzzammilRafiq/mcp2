import Groq from "groq-sdk";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "groq-sdk/resources/chat/completions.mjs";
import fs from "fs";
import path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import readline from "readline/promises";

interface MCPServerDefinition {
  command: string;
  args: string[];
}

interface InternalServerRecord {
  client: Client;
  transport: StdioClientTransport;
  tools: { name: string; description?: string; input_schema?: unknown }[];
}

export class MCPClient {
  private groq: Groq;
  private servers: Record<string, InternalServerRecord> = {};
  private model: string;
  private conversation: ChatCompletionMessageParam[] | null = null;

  constructor() {
    this.groq = new Groq({});
    this.model = "moonshotai/kimi-k2-instruct"; // Hardcoded default model
  }

  private async connectSingle(serverName: string, def: MCPServerDefinition) {
    const client = new Client({ name: `mcp-client-cli-${serverName}`, version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: def.command,
      args: def.args,
    });
    await client.connect(transport);
    const toolsResult = await client.listTools();
    const tools = toolsResult.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));
    this.servers[serverName] = { client, transport, tools };
    console.log(`Connected: ${serverName} -> tools: ${tools.map((t) => t.name).join(", ") || "(none)"}`);
  }

  /**
   * Connect via legacy single-script path (js/py) for backward compatibility.
   */
  async connectToServer(scriptPath: string) {
    const isJs = scriptPath.endsWith(".js");
    const isPy = scriptPath.endsWith(".py");
    if (!isJs && !isPy) {
      throw new Error("Server script must be a .js or .py file");
    }
    const command = isPy ? (process.platform === "win32" ? "python" : "python3") : process.execPath;
    await this.connectSingle(path.basename(scriptPath, path.extname(scriptPath)), {
      command,
      args: [scriptPath],
    });
  }

  /**
   * Load a JSON config file with shape: { "mcpServers": { "name": { command, args, env? } } }
   */
  async connectFromConfig(configPath: string) {
    const full = path.resolve(configPath);
    if (!fs.existsSync(full)) throw new Error(`Config file not found: ${full}`);
    const raw = JSON.parse(fs.readFileSync(full, "utf8"));
    if (!raw.mcpServers || typeof raw.mcpServers !== "object") {
      throw new Error("Config must contain mcpServers object");
    }
    const entries = Object.entries(raw.mcpServers) as [string, MCPServerDefinition][];
    if (!entries.length) throw new Error("No servers defined in config");
    for (const [name, def] of entries) {
      await this.connectSingle(name, def);
    }
  }

  private aggregateTools(): { server: string; name: string; description?: string; input_schema?: unknown }[] {
    return Object.entries(this.servers).flatMap(([server, rec]) =>
      rec.tools.map((t) => ({ server, name: t.name, description: t.description, input_schema: t.input_schema }))
    );
  }
  setModel(model: string) {
    this.model = model;
  }
  listAllTools() {
    return this.aggregateTools();
  }
  resetConversation(systemPrompt?: string) {
    this.conversation = [
      {
        role: "system",
        content:
          systemPrompt ||
          "You are an assistant that can call external tools via function calling. When a tool is appropriate, call it. Otherwise, answer directly.",
      },
    ];
  }
  async processQuery(query: string) {
    // Build Groq messages
    const messages: ChatCompletionMessageParam[] = [
      {
        role: "system",
        content:
          "You are an assistant that can call external tools via function calling. When a tool is appropriate, call it. Otherwise, answer directly.",
      },
      { role: "user", content: query },
    ];

    // Map MCP tools to Groq function tools
    const aggregated = this.aggregateTools();
    const tools: ChatCompletionTool[] = aggregated.map((t) => ({
      type: "function",
      function: {
        // Namespace tool name with server to avoid collisions: serverName::toolName
        name: `${t.server}::${t.name}`,
        description: t.description || undefined,
        // Groq expects JSON schema under `parameters`
        // MCP exposes input_schema in snake_case; we pass through directly if present
        parameters: (t as any).input_schema || { type: "object", properties: {} },
      },
    }));

    // First model call
    const first = await this.groq.chat.completions.create({
      model: this.model,
      messages,
      tools,
      tool_choice: "auto",
      max_completion_tokens: 1000,
      stream: false,
    });

    const firstMessage = first.choices[0]?.message;
    if (!firstMessage) return "(No response)";

    messages.push(firstMessage as ChatCompletionMessageParam);

    const toolCalls = (firstMessage as any).tool_calls as
      | {
          id: string;
          function: { name: string; arguments: string };
        }[]
      | undefined;

    if (toolCalls && toolCalls.length) {
      for (const call of toolCalls) {
        try {
          const args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
          // Extract server + tool name
          const [serverName, toolName] = call.function.name.split("::");
          if (!serverName || !toolName) throw new Error("Malformed tool name (expected server::tool)");
          const server = this.servers[serverName];
          if (!server) throw new Error(`Unknown server '${serverName}'`);
          const result = await server.client.callTool({
            name: toolName,
            arguments: args,
          });

          // Normalize tool result content to a string
          let toolContent: string;
          if (Array.isArray(result.content)) {
            toolContent = result.content.map((c: any) => (typeof c === "string" ? c : JSON.stringify(c))).join("\n");
          } else if (typeof result.content === "string") {
            toolContent = result.content;
          } else {
            toolContent = JSON.stringify(result.content);
          }

          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: toolContent,
          } as any);
        } catch (err) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: `Tool execution error for ${call.function.name}: ${(err as Error).message}`,
          } as any);
        }
      }

      const second = await this.groq.chat.completions.create({
        model: this.model,
        messages,
        max_completion_tokens: 1000,
      });
      const finalMsg = second.choices[0]?.message?.content;
      return typeof finalMsg === "string" ? finalMsg : JSON.stringify(finalMsg);
    }

    // No tool calls; just return first assistant content
    return typeof firstMessage.content === "string" ? firstMessage.content : JSON.stringify(firstMessage.content);
  }
  async chatLoop() {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    try {
      console.log("\nMCP Client Started!");
      console.log("Type your queries or 'quit' to exit.");

      while (true) {
        const message = await rl.question("\nQuery: ");
        if (message.toLowerCase() === "quit") {
          break;
        }
        const response = await this.processQuery(message);
        console.log("\n" + response);
      }
    } finally {
      rl.close();
    }
  }

  async cleanup() {
    for (const { client } of Object.values(this.servers)) {
      try {
        await client.close();
      } catch {
        /* ignore */
      }
    }
  }

  /** Stateful conversation-aware processing (preserves history). */
  private async processConversationTurn(userText: string): Promise<string> {
    if (!this.conversation) this.resetConversation();
    this.conversation!.push({ role: "user", content: userText });

    // Build tool list each turn (in case servers added dynamically later)
    const aggregated = this.aggregateTools();
    const tools: ChatCompletionTool[] = aggregated.map((t) => ({
      type: "function",
      function: {
        name: `${t.server}::${t.name}`,
        description: t.description || undefined,
        parameters: (t as any).input_schema || { type: "object", properties: {} },
      },
    }));

    const first = await this.groq.chat.completions.create({
      model: this.model,
      messages: this.conversation as any,
      tools,
      tool_choice: "auto",
      max_completion_tokens: 800,
      stream: false,
    });
    const firstMsg = first.choices[0]?.message;
    if (!firstMsg) return "(No response)";
    this.conversation!.push(firstMsg as ChatCompletionMessageParam);

    const toolCalls = (firstMsg as any).tool_calls as
      | { id: string; function: { name: string; arguments: string } }[]
      | undefined;

    if (toolCalls?.length) {
      for (const call of toolCalls) {
        try {
          const args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
          const [serverName, toolName] = call.function.name.split("::");
          if (!serverName || !toolName) throw new Error("Malformed tool name");
          const server = this.servers[serverName];
          if (!server) throw new Error(`Unknown server '${serverName}'`);
          const result = await server.client.callTool({ name: toolName, arguments: args });
          let toolContent: string;
          if (Array.isArray(result.content)) {
            toolContent = result.content.map((c: any) => (typeof c === "string" ? c : JSON.stringify(c))).join("\n");
          } else if (typeof result.content === "string") toolContent = result.content;
          else toolContent = JSON.stringify(result.content);
          this.conversation!.push({ role: "tool", tool_call_id: call.id, content: toolContent } as any);
        } catch (err) {
          this.conversation!.push({
            role: "tool",
            tool_call_id: call.id,
            content: `Tool error (${call.function.name}): ${(err as Error).message}`,
          } as any);
        }
      }
      const follow = await this.groq.chat.completions.create({
        model: this.model,
        messages: this.conversation as any,
        max_completion_tokens: 800,
      });
      const finalMsg = follow.choices[0]?.message;
      if (finalMsg) this.conversation!.push(finalMsg as ChatCompletionMessageParam);
      return typeof finalMsg?.content === "string" ? finalMsg.content : JSON.stringify(finalMsg?.content ?? "");
    }
    return typeof firstMsg.content === "string" ? firstMsg.content : JSON.stringify(firstMsg.content);
  }

  /** Shell loop with conversation memory and commands. */
  async shellLoop() {
    this.resetConversation();
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const helpText = `Commands:\n  /help                Show this help\n  /tools               List available tools\n  /model <name>        Switch model for subsequent turns\n  /reset               Reset conversation (keep system prompt)\n  /save <file>         Save transcript (JSON)\n  /exit | /quit | /q   Exit shell\n`;
    console.log("\nMCP LLM Shell. Type /help for commands.\n");
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const line = await rl.question("» ");
        const input = line.trim();
        if (!input) continue;
        if (input.startsWith("/")) {
          const parts = input.slice(1).split(/\s+/);
          const cmd = parts[0];
          const rest = parts.slice(1);
          if (!cmd) {
            console.log("(Empty command)");
            continue;
          }
          switch (cmd.toLowerCase()) {
            case "help":
              console.log(helpText);
              break;
            case "exit":
            case "quit":
            case "q":
              return;
            case "tools": {
              const tools = this.listAllTools();
              if (!tools.length) console.log("(No tools)");
              else
                tools.forEach((t) =>
                  console.log(` - ${t.server}::${t.name}${t.description ? " - " + t.description : ""}`)
                );
              break;
            }
            case "model": {
              if (!rest.length) console.log("Usage: /model <name>");
              else {
                this.setModel(rest.join(" "));
                console.log(`Model set to ${rest.join(" ")}`);
              }
              break;
            }
            case "reset":
              this.resetConversation();
              console.log("Conversation reset.");
              break;
            case "save": {
              if (!rest.length) {
                console.log("Usage: /save <file>");
                break;
              }
              const file = rest.join(" ");
              try {
                fs.writeFileSync(file, JSON.stringify(this.conversation, null, 2));
                console.log(`Saved to ${file}`);
              } catch (e) {
                console.log(`Save failed: ${(e as Error).message}`);
              }
              break;
            }
            default:
              console.log(`Unknown command: /${cmd}. Type /help.`);
          }
          continue;
        }
        const answer = await this.processConversationTurn(input);
        console.log("\n" + answer + "\n");
      }
    } finally {
      rl.close();
    }
  }
}
async function main(argv: string[]) {
  // Simple flag parser
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const [k, v] = a.includes("=") ? a.split("=", 2) : [a, undefined];
      if (v !== undefined) {
        flags[k.slice(2)] = v;
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("--") && !next.startsWith("-")) {
          flags[a.slice(2)] = next;
          i++;
        } else {
          flags[a.slice(2)] = true;
        }
      }
    } else if (a.startsWith("-")) {
      // short flags collapsed (treat each char as boolean)
      for (const ch of a.slice(1)) flags[ch] = true;
    } else {
      positional.push(a);
    }
  }

  const showHelp = !!flags.help || !!flags.h;
  if (showHelp) {
    console.log(
      `MCP Client CLI\n\nUsage:\n  bun run node/client.ts --config node/mcp.config.json --interactive\n  bun run node/client.ts --config node/mcp.config.json --query "What time is it?" [--json]\n  bun run node/client.ts path/to/server.js --interactive\n\nFlags:\n  --config <file>       JSON config with mcpServers map\n  --query <text>        Run a single query (non-interactive)\n  --interactive         Force interactive REPL/chat session\n  --list-tools          List available tools (after connect)\n  --model <name>        Override hardcoded model\n  --json                Output machine-readable JSON object for single query\n  -h, --help            Show this help message\n\nPositional (legacy):\n  <server_script|config.json>  If provided without flags, will attempt interactive mode.\n`
    );
    return;
  }

  // Connection targets
  const configPath = (flags.config as string) || positional.find((p) => p.endsWith(".json"));
  const scriptTargets = positional.filter((p) => !p.endsWith(".json"));
  const query = flags.query as string | undefined;
  const shellMode = !!flags.shell;
  const interactive = !shellMode && (!!flags.interactive || (!query && !flags["list-tools"])); // default interactive if nothing else specified
  const listToolsFlag = !!flags["list-tools"];
  const jsonOutput = !!flags.json;
  const modelOverride = flags.model as string | undefined;

  if (!configPath && scriptTargets.length === 0) {
    console.error("No config or server script specified. Use --help for usage.");
    process.exit(1);
  }

  const client = new MCPClient();
  if (modelOverride) client.setModel(modelOverride);
  try {
    if (configPath) await client.connectFromConfig(configPath);
    for (const s of scriptTargets) await client.connectToServer(s);

    if (listToolsFlag) {
      const tools = client.listAllTools();
      if (tools.length === 0) {
        console.log("(No tools available)");
      } else {
        console.log("Available tools:");
        for (const t of tools) {
          console.log(` - ${t.server}::${t.name}${t.description ? " - " + t.description : ""}`);
        }
      }
      if (!interactive && !query) return; // exit after listing if no further action
    }

    if (query) {
      const answer = await client.processQuery(query);
      if (jsonOutput) {
        console.log(JSON.stringify({ query, answer }, null, 2));
      } else {
        console.log(answer);
      }
      if (!interactive) return; // single-shot mode
    }

    if (shellMode) {
      await client.shellLoop();
    } else if (interactive) {
      await client.chatLoop();
    }
  } finally {
    await client.cleanup();
  }
}

// Auto-run if executed directly (Bun & Node ESM support)
// Bun provides import.meta.main; fallback for Node using argv path match.
// @ts-ignore - Bun's import.meta.main not in standard types yet
if ((import.meta as any).main || process.argv[1]?.endsWith("client.ts")) {
  main(process.argv.slice(2)).catch((err) => {
    console.error("Fatal CLI error", err);
    process.exit(1);
  });
}
