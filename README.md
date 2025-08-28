# mcp

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

This project was created using `bun init` in bun v1.2.20. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.

## MCP Client + Time Server (Bun)

The multi-server MCP client (Groq-backed) plus a sample Time MCP server are included.

IMPORTANT: The Groq API key & model are hardcoded in `node/client.ts` (constructor). Replace the placeholder `REPLACE_WITH_GROQ_KEY` with your actual key.

### Quick Start (Time server)

Run the client with the config (root or `node/` path depending on where you placed it):

```bash
bun run node/client.ts --config node/mcp.config.json --list-tools
```

Then run a single query:

```bash
bun run node/client.ts --config node/mcp.config.json --query "What time is it?"
```

Or start the interactive shell (conversation memory + commands):

```bash
bun run node/client.ts --config node/mcp.config.json --shell
```

Example tool-forcing prompt inside shell:

```
» Call time::current_time with offsetMinutes -300 and format locale.
```

### CLI Flags

```
--config <file>    JSON config with mcpServers map
--query <text>     Single-shot question (non-interactive)
--interactive      Basic interactive loop (stateless per turn)
--shell            Stateful shell with conversation memory & commands
--list-tools       List all available namespaced tools
--model <name>     Override the hardcoded model for this run
--json             JSON output for single-shot query
-h, --help         Help text
```

If you provide only a script or config path without flags, it defaults to interactive chat (non-shell) mode.

### Shell Commands

Inside `--shell` mode you can use:

```
/help              Show command list
/tools             List tools
/model <name>      Switch model mid-session
/reset             Reset conversation (keeps system prompt)
/save <file>       Save transcript JSON
/exit | /quit | /q Exit shell
```

## Adding More Servers

Edit `node/mcp.config.json` (or the root `mcp.config.json`) and add additional entries under `mcpServers`:

```jsonc
{
  "mcpServers": {
    "time": { "command": "bun", "args": ["./time-server.ts"], "env": {} },
    "another": { "command": "bun", "args": ["./another-server.ts"] }
  }
}
```

Each tool will be exposed to the model namespaced as `serverName::toolName` (e.g. `time::current_time`).

## Time Server Tool Schema

Tool: `current_time`
Args:

- `offsetMinutes` (int, optional) – Minutes to add to the current UTC time.
- `format` ("iso" | "epoch" | "locale", optional) – Output format (default iso).

Returns JSON string with fields: `original_utc`, `offset_applied_minutes`, `format`, `value`.

### Example Single Query (JSON output)

```bash
bun run node/client.ts --config node/mcp.config.json --query "Give epoch time" --json
```

## Troubleshooting

- If Bun can't find dependencies, run `bun install` again.
- If the model doesn't call a tool, explicitly instruct it: _"Use the time::current_time function"_.
- Ensure your config path matches where the file actually lives (root vs `node/`).
- For a missing config error, confirm the absolute path you passed exists.

## Development Notes

- API key & model are intentionally not read from environment variables (hardcoded per current setup). Adjust the constructor of `MCPClient` to change this behavior.
- Shell mode preserves history and tool outputs; basic mode does not.
- Tool names are namespaced to avoid collisions across multiple MCP servers.
