import type { McpServer } from "@modelcontextprotocol/server";

import { registerEssentialTools } from "@/lib/mcp/tools/essential";

export function registerCashflowTools(server: McpServer) {
  registerEssentialTools(server);
}
