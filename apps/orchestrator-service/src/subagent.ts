import { randomUUID } from "node:crypto";

import type { ResolvedPrincipalContext } from "@manasvi/contracts";
import { InMemoryToolRegistry } from "@manasvi/tool-registry";

import {
  GovernedAgentRuntime,
  type AgentRuntimeRunInput,
  type GovernedAgentRuntimeDependencies
} from "./agent-runtime.js";

const SPAWN_TOOL_IDS = new Set(["tool.subagents", "tool.sessions-spawn"]);
const DEFAULT_MAX_DEPTH = 2;
const MAX_CHILD_ITERATIONS = 4;

export interface RunSubagentInput {
  deps: GovernedAgentRuntimeDependencies;
  tenantId: string;
  workspaceId: string;
  principalContext: ResolvedPrincipalContext;
  trace: AgentRuntimeRunInput["trace"];
  goal: string;
  allowedToolIds?: string[];
  maxIterations?: number;
  parentSessionId?: string;
  depth?: number;
  maxDepth?: number;
}

export interface SubagentRunResult {
  operation: "spawn";
  success: boolean;
  subagentId?: string;
  status?: string;
  responseText?: string;
  summary?: string;
}

function clampChildIterations(value: number | undefined): number {
  if (value === undefined) {
    return 2;
  }
  return Math.min(Math.max(Math.floor(value), 1), MAX_CHILD_ITERATIONS);
}

function buildChildToolRegistry(input: RunSubagentInput): InMemoryToolRegistry {
  const requestedToolIds = input.allowedToolIds?.length ? new Set(input.allowedToolIds) : undefined;
  const registry = new InMemoryToolRegistry({ preloadBuiltIns: false });
  for (const entry of input.deps.toolRegistry.list({ status: "enabled" })) {
    if (SPAWN_TOOL_IDS.has(entry.toolId)) {
      continue;
    }
    if (requestedToolIds && !requestedToolIds.has(entry.toolId)) {
      continue;
    }
    if (!requestedToolIds && entry.manifest.mutability !== "read_only") {
      continue;
    }
    registry.register({
      manifest: entry.manifest,
      registeredBy: input.deps.servicePrincipal
    });
  }
  return registry;
}

export async function runSubagent(input: RunSubagentInput): Promise<SubagentRunResult> {
  const depth = input.depth ?? 0;
  const maxDepth = input.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (depth >= maxDepth) {
    return {
      operation: "spawn",
      success: false,
      status: "refused",
      responseText: "Subagent depth limit reached.",
      summary: "Subagent depth limit reached."
    };
  }

  const childSessionId = `session:subagent:${randomUUID()}`;
  const childRegistry = buildChildToolRegistry(input);
  const childRuntime = new GovernedAgentRuntime({
    ...input.deps,
    toolRegistry: childRegistry
  });
  const childRun = await childRuntime.runTurn({
    tenantId: input.tenantId,
    workspaceId: input.workspaceId,
    messageText: input.goal,
    principalContext: input.principalContext,
    trace: {
      traceId: randomUUID(),
      correlationId: input.trace.correlationId,
      parentTraceId: input.trace.traceId
    },
    sessionId: childSessionId,
    config: {
      maxIterations: clampChildIterations(input.maxIterations)
    }
  });
  const status = childRun.outcome.status;
  const responseText = childRun.outcome.responseText;
  return {
    operation: "spawn",
    success: status === "completed",
    subagentId: childRun.runId,
    status,
    ...(responseText ? { responseText } : {}),
    summary: responseText ?? `Subagent finished with status ${status}.`
  };
}

