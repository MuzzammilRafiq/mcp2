import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// Simple Time MCP Server
// Exposes a single tool `current_time` which returns the current time in ISO format
// Can optionally accept a timezone offset (in minutes) to adjust the returned time.

const server = new McpServer({
  name: "time",
  version: "1.0.0",
  capabilities: {
    resources: {},
    tools: {},
  },
});

// Define schema for tool input
const timeArgsShape = {
  offsetMinutes: z
    .number()
    .int()
    .describe("Optional timezone offset in minutes from UTC (e.g. -300 for UTC-5)")
    .optional(),
  format: z
    .enum(["iso", "epoch", "locale"]) // basic choices
    .describe("Output format: iso (default), epoch (ms), or locale string")
    .optional(),
};

server.tool("current_time", "Get the current time with optional offset and format", timeArgsShape, async (args) => {
  const now = new Date();
  let adjusted = now;
  if (typeof args.offsetMinutes === "number") {
    adjusted = new Date(now.getTime() + args.offsetMinutes * 60 * 1000);
  }
  let value: string;
  switch (args.format) {
    case "epoch":
      value = adjusted.getTime().toString();
      break;
    case "locale":
      value = adjusted.toLocaleString();
      break;
    case "iso":
    default:
      value = adjusted.toISOString();
  }
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          original_utc: now.toISOString(),
          offset_applied_minutes: args.offsetMinutes ?? 0,
          format: args.format || "iso",
          value,
        }),
      },
    ],
  };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Time MCP Server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error in time server", err);
  process.exit(1);
});
