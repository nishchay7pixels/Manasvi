/**
 * Register MCP tools (discovered by the execution manager) into the orchestrator
 * tool registry at startup. These tools are governed exactly like built-in tools
 * — the only difference is that execution is routed to the execution manager's
 * MCP host instead of the JS sandbox.
 *
 * Resilient: if the execution manager is unreachable or returns nothing, the
 * orchestrator simply starts with no MCP tools (logged, not fatal).
 */
import type { PrincipalReference, ToolManifest } from "@manasvi/contracts";
import type { InMemoryToolRegistry } from "@manasvi/tool-registry";

function log(level: "info" | "warn", message: string, extra: Record<string, unknown> = {}): void {
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      service: "orchestrator-service",
      message,
      ...extra
    })
  );
}

export async function registerMcpTools(input: {
  executionManagerBaseUrl: string;
  toolRegistry: InMemoryToolRegistry;
  servicePrincipal: PrincipalReference;
  timeoutMs?: number;
}): Promise<number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 5000);
  try {
    const response = await fetch(`${input.executionManagerBaseUrl}/mcp/tools`, {
      signal: controller.signal
    });
    if (!response.ok) {
      log("warn", "MCP tool discovery returned non-OK", { status: response.status });
      return 0;
    }
    const body = (await response.json()) as { tools?: ToolManifest[] };
    const tools = body.tools ?? [];
    let registered = 0;
    for (const manifest of tools) {
      try {
        input.toolRegistry.register({ manifest, registeredBy: input.servicePrincipal });
        registered += 1;
      } catch (error) {
        log("warn", "Skipped invalid MCP tool manifest", {
          toolId: (manifest as { toolId?: string }).toolId,
          error: error instanceof Error ? error.message : "unknown"
        });
      }
    }
    if (registered > 0) {
      log("info", "Registered MCP tools", { count: registered });
    }
    return registered;
  } catch (error) {
    log("warn", "MCP tool discovery unavailable — starting without MCP tools", {
      error: error instanceof Error ? error.message : "unknown"
    });
    return 0;
  } finally {
    clearTimeout(timer);
  }
}
