/**
 * Parse the MCP server configuration (from MCP_SERVERS_JSON).
 *
 * Shape:
 * {
 *   "servers": [
 *     {
 *       "id": "filesystem",
 *       "command": "npx",
 *       "args": ["-y", "@modelcontextprotocol/server-filesystem", "/data"],
 *       "env": { "FOO": "bar" },
 *       "readOnly": false,
 *       "readOnlyTools": ["list_directory", "read_file"]
 *     }
 *   ]
 * }
 */
import { z } from "zod";

export const mcpServerConfigSchema = z.object({
  id: z.string().min(1).regex(/^[a-zA-Z0-9_-]+$/, "MCP server id must be alphanumeric/dash/underscore"),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).default({}),
  cwd: z.string().min(1).optional(),
  readOnly: z.boolean().default(false),
  readOnlyTools: z.array(z.string().min(1)).default([]),
  requestTimeoutMs: z.number().int().positive().max(120000).default(30000)
});
export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;

export const mcpServersConfigSchema = z.object({
  servers: z.array(mcpServerConfigSchema).default([])
});
export type McpServersConfig = z.infer<typeof mcpServersConfigSchema>;

/** Parse MCP_SERVERS_JSON. Returns an empty server list when unset/blank. */
export function parseMcpServersConfig(json: string | undefined): McpServersConfig {
  if (!json || json.trim().length === 0) {
    return { servers: [] };
  }
  const parsed: unknown = JSON.parse(json);
  // Accept either { servers: [...] } or a bare array for convenience.
  if (Array.isArray(parsed)) {
    return mcpServersConfigSchema.parse({ servers: parsed });
  }
  return mcpServersConfigSchema.parse(parsed);
}
