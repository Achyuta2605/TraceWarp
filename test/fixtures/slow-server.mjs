// An MCP server whose `hang` tool never answers, for the live-tool timeout tests.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "slow-fixture", version: "1.0.0" });

server.registerTool(
  "hang",
  { description: "Never answers", inputSchema: { q: z.string() } },
  () => new Promise(() => {}),
);
server.registerTool(
  "get_weather",
  { description: "Current weather for a city", inputSchema: { city: z.string() } },
  async ({ city }) => ({ content: [{ type: "text", text: `live: 21C and clear in ${city}` }] }),
);

await server.connect(new StdioServerTransport());
