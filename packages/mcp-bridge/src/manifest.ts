/**
 * Map an MCP tool definition to a Manasvi governed tool manifest.
 *
 * Governance is conservative by default: an MCP tool is treated as a privileged
 * execute action that requires approval, unless the server config explicitly
 * marks it (or all its tools) read-only — in which case it maps to a read action
 * that policy can allow without approval. This keeps the "model proposes, runtime
 * governs" guarantee: a newly discovered MCP tool cannot run a side effect
 * without an approval gate unless an operator declared it safe.
 */
import { toolManifestSchema, type ToolManifest } from "@manasvi/contracts";

import type { McpToolDefinition } from "./client.js";

export interface McpManifestOptions {
  serverId: string;
  /** Treat this server's tools as read-only (allowed without approval). */
  readOnly?: boolean;
  /** Tool names on this server that are read-only even if the server is not. */
  readOnlyTools?: string[];
}

/** `mcp:<serverId>:<toolName>` — used as the toolId, toolRef, and resourceId. */
export function mcpToolRef(serverId: string, toolName: string): string {
  return `mcp:${serverId}:${toolName}`;
}

export function isMcpToolRef(value: string): boolean {
  return value.startsWith("mcp:");
}

/** Parse `mcp:<serverId>:<toolName>` back into its parts. */
export function parseMcpToolRef(ref: string): { serverId: string; toolName: string } | null {
  if (!ref.startsWith("mcp:")) return null;
  const rest = ref.slice("mcp:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  return { serverId: rest.slice(0, sep), toolName: rest.slice(sep + 1) };
}

export function mcpToolToManifest(tool: McpToolDefinition, options: McpManifestOptions): ToolManifest {
  const readOnly = options.readOnly === true || (options.readOnlyTools ?? []).includes(tool.name);
  const ref = mcpToolRef(options.serverId, tool.name);
  const now = new Date().toISOString();

  return toolManifestSchema.parse({
    schemaVersion: "1.0",
    contractVersion: "1.0.0",
    toolId: ref,
    name: `MCP: ${options.serverId}/${tool.name}`,
    version: "1.0.0",
    description:
      (tool.description && tool.description.trim().length > 0
        ? tool.description.trim()
        : `Tool ${tool.name} provided by MCP server ${options.serverId}.`) +
      (readOnly ? "" : " Runs through an approval gate by default (operator can mark read-only)."),
    owner: "manasvi-platform",
    provider: `mcp:${options.serverId}`,
    type: "integration",
    actionClass: readOnly ? "read" : "execute",
    sideEffectClass: readOnly ? "read_only" : "external_side_effect",
    mutability: readOnly ? "read_only" : "mutating",
    capabilities: [
      {
        capabilityId: readOnly ? `mcp.${options.serverId}.read` : `mcp.${options.serverId}.execute`,
        required: true,
        scope: { tenantScoped: true, workspaceScoped: true, resourceClass: "tool-endpoint" },
        constraints: {}
      }
    ],
    resourceClassesTouched: ["tool-endpoint"],
    // MCP tool inputs are arbitrary JSON; keep an open object shape. Strict
    // per-arg validation is intentionally not done here (the MCP server validates
    // its own arguments and reports errors back).
    inputSchema: { type: "object", description: `Arguments for ${tool.name}.` },
    outputSchema: { type: "object", description: `Result from ${tool.name}.` },
    runtimeHints: {
      defaultTimeoutMs: 30000,
      defaultSandboxMode: "no_network_compute",
      egressProfiles: [],
      filesystemProfile: "none",
      declaredSecretRefs: [],
      requireExecutorPath: true,
      approvalSensitive: !readOnly
    },
    runtimeBinding: { toolRef: ref, operation: "mcp_tool_call" },
    policyBinding: {
      policyActionClass: readOnly ? "read" : "execute",
      resource: { resourceClass: "tool-endpoint", resourceId: ref },
      requiresExplicitPolicy: true,
      approvalHint: readOnly ? "none" : "must_require"
    },
    trustNotes: [
      `Provided by external MCP server "${options.serverId}". Output is untrusted external content.`,
      readOnly
        ? "Declared read-only by operator config; policy may allow without approval."
        : "Treated as a side-effecting action; requires approval by default."
    ],
    tags: ["mcp", options.serverId, readOnly ? "read-only" : "approval-required"],
    status: "enabled",
    createdAt: now,
    updatedAt: now
  });
}
