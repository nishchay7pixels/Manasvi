/**
 * Hosts the configured MCP servers for a service (the execution-manager).
 *
 * Responsibilities:
 *   - spawn each configured server and run discovery (tools/list)
 *   - expose discovered tools as Manasvi manifests
 *   - route a governed tool call to the right server (tools/call)
 *
 * The host performs NO authorization. Calls reach it only after the execution
 * manager has run the full intent/artifact/policy validation.
 */
import type { ToolManifest } from "@manasvi/contracts";

import { McpStdioClient } from "./client.js";
import type { McpServersConfig, McpServerConfig } from "./config.js";
import { mcpToolToManifest, parseMcpToolRef } from "./manifest.js";

interface HostedServer {
  config: McpServerConfig;
  client: McpStdioClient;
}

export class McpHost {
  private readonly servers = new Map<string, HostedServer>();
  private manifests: ToolManifest[] = [];
  private started = false;

  constructor(private readonly config: McpServersConfig) {}

  get enabled(): boolean {
    return this.config.servers.length > 0;
  }

  /**
   * Start all servers and run discovery. A failing server is skipped (logged via
   * the returned errors) rather than blocking the whole service.
   */
  async start(): Promise<{ manifests: ToolManifest[]; errors: Array<{ serverId: string; error: string }> }> {
    const errors: Array<{ serverId: string; error: string }> = [];
    const manifests: ToolManifest[] = [];
    for (const serverConfig of this.config.servers) {
      try {
        const client = new McpStdioClient({
          command: serverConfig.command,
          args: serverConfig.args,
          env: serverConfig.env,
          ...(serverConfig.cwd ? { cwd: serverConfig.cwd } : {}),
          requestTimeoutMs: serverConfig.requestTimeoutMs
        });
        await client.start();
        const tools = await client.listTools();
        this.servers.set(serverConfig.id, { config: serverConfig, client });
        for (const tool of tools) {
          manifests.push(
            mcpToolToManifest(tool, {
              serverId: serverConfig.id,
              readOnly: serverConfig.readOnly,
              readOnlyTools: serverConfig.readOnlyTools
            })
          );
        }
      } catch (error) {
        errors.push({ serverId: serverConfig.id, error: error instanceof Error ? error.message : "unknown" });
      }
    }
    this.manifests = manifests;
    this.started = true;
    return { manifests, errors };
  }

  getManifests(): ToolManifest[] {
    return this.manifests;
  }

  /** Call a tool by its Manasvi toolRef (`mcp:<serverId>:<toolName>`). */
  async callByRef(toolRef: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    if (!this.started) {
      throw new Error("MCP host not started");
    }
    const parsed = parseMcpToolRef(toolRef);
    if (!parsed) {
      throw new Error(`Not an MCP tool ref: ${toolRef}`);
    }
    const server = this.servers.get(parsed.serverId);
    if (!server) {
      throw new Error(`Unknown MCP server: ${parsed.serverId}`);
    }
    const result = await server.client.callTool(parsed.toolName, args);
    const text = result.content
      .map((part) => (typeof part.text === "string" ? part.text : JSON.stringify(part)))
      .join("\n");
    return { text, isError: result.isError };
  }

  async stop(): Promise<void> {
    for (const [, server] of this.servers) {
      await server.client.stop();
    }
    this.servers.clear();
    this.started = false;
  }
}
