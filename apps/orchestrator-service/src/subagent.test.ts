import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import type {
  AssembledContext,
  PlannerDecision,
  PlannerRequest,
  PolicyEvaluationResponse,
  ResolvedPrincipalContext
} from "@manasvi/contracts";
import { plannerDecisionSchema } from "@manasvi/contracts";
import { BUILTIN_TOOL_SPECS } from "@manasvi/tool-sdk";
import { InMemoryToolRegistry } from "@manasvi/tool-registry";

import type { GovernedAgentRuntimeDependencies, PlannerModelProvider } from "./agent-runtime.js";
import { runSubagent } from "./subagent.js";

function basePrincipalContext(): ResolvedPrincipalContext {
  return {
    caller: { principalType: "service", principalId: "service:orchestrator-service" },
    actor: { principalType: "human_user", principalId: "user:alice" },
    authenticated: true,
    authnStrength: "strong",
    tenantId: "tenant-local",
    workspaceId: "workspace-local",
    scopes: []
  };
}

function basePolicyDecision(overrides?: Partial<PolicyEvaluationResponse>): PolicyEvaluationResponse {
  return {
    schemaVersion: "1.0",
    decisionId: `decision:${randomUUID()}`,
    decision: "ALLOW",
    reasonCodes: ["ALLOW_BY_POLICY"],
    approvalRequired: false,
    conditions: [],
    risk: {
      score: 35,
      level: "medium",
      factors: []
    },
    policySetVersion: "default",
    policySourceRef: "configs/policies/default-policy-set.json",
    ttlSeconds: 300,
    auditRecordId: `audit:${randomUUID()}`,
    trace: {
      traceId: randomUUID(),
      correlationId: randomUUID()
    },
    ...overrides
  };
}

function buildAssembledContext(userMessage: string): AssembledContext {
  const now = new Date().toISOString();
  return {
    session: {
      schemaVersion: "1.0",
      contractVersion: "1.0.0",
      sessionId: "session:test",
      sessionType: "user_interaction",
      isolationMode: "per_user_isolated",
      status: "active",
      tenantId: "tenant-local",
      workspaceId: "workspace-local",
      owner: { principalType: "human_user", principalId: "user:alice" },
      createdBy: { principalType: "service", principalId: "service:orchestrator-service" },
      participants: [],
      contextPolicyHints: {},
      tags: [],
      createdAt: now,
      lastActivityAt: now,
      riskProfile: {
        level: "low",
        factors: [],
        unsafeRequestCount: 0,
        untrustedContentRatio: 0,
        secretWorkflow: false,
        privilegedExecution: false,
        pluginInvolved: false,
        remoteNodeInvolved: false,
        approvalSensitive: false
      }
    },
    chunks: [
      {
        chunkId: "chunk:message",
        sessionId: "session:test",
        tenantId: "tenant-local",
        workspaceId: "workspace-local",
        content: userMessage,
        tokenEstimate: 12,
        createdAt: now,
        sticky: false,
        stale: false,
        role: "user_goal",
        provenance: {
          sourceType: "session-message",
          sourceId: "message:1",
          sourceRef: "message:1",
          observedAt: now,
          trustClassification: "USER_OWNED",
          authority: "informational",
          tenantId: "tenant-local",
          workspaceId: "workspace-local",
          sessionId: "session:test",
          contentCategory: "user-input",
          transformation: {
            transformed: false,
            derivedFromChunkIds: [],
            derivedFromSourceRefs: []
          }
        },
        metadata: {}
      }
    ],
    trace: {
      traceId: "ctx-trace:test",
      messageId: "message:1",
      sessionId: "session:test",
      tenantId: "tenant-local",
      workspaceId: "workspace-local",
      resolvedBy: "test",
      resolvedAt: now,
      isolationMode: "per_user_isolated",
      riskProfile: {
        level: "low",
        factors: [],
        unsafeRequestCount: 0,
        untrustedContentRatio: 0,
        secretWorkflow: false,
        privilegedExecution: false,
        pluginInvolved: false,
        remoteNodeInvolved: false,
        approvalSensitive: false
      },
      consideredSources: ["session-message"],
      entries: [],
      includedChunkIds: ["chunk:message"],
      excludedChunkIds: [],
      tokenBudget: 2048,
      tokenUsed: 12,
      trace: {
        traceId: randomUUID(),
        correlationId: randomUUID()
      }
    }
  };
}

class SequencePlannerProvider implements PlannerModelProvider {
  private index = 0;

  constructor(private readonly sequence: Array<{ decision?: unknown; parser?: (request: PlannerRequest) => unknown }>) {}

  async invokePlanner(input: { plannerRequest: PlannerRequest }): Promise<{
    modelResponse: {
      requestId: string;
      outputText: string;
      mode: "mock";
      provider: "mock";
      model: string;
      latencyMs: number;
    };
    plannerResponse: {
      schemaVersion: "1.0";
      requestId: string;
      decision: PlannerDecision;
    };
  }> {
    const step = this.sequence[Math.min(this.index, this.sequence.length - 1)];
    this.index += 1;
    if (!step) {
      throw new Error("planner sequence empty");
    }
    const parsed = plannerDecisionSchema.parse(step.parser ? step.parser(input.plannerRequest) : step.decision);
    return {
      modelResponse: {
        requestId: input.plannerRequest.requestId,
        outputText: JSON.stringify(parsed),
        mode: "mock",
        provider: "mock",
        model: "test",
        latencyMs: 1
      },
      plannerResponse: {
        schemaVersion: "1.0",
        requestId: input.plannerRequest.requestId,
        decision: parsed
      }
    };
  }
}

function createDeps(options: {
  plannerSequence: ConstructorParameters<typeof SequencePlannerProvider>[0];
  toolRegistry?: InMemoryToolRegistry;
}): GovernedAgentRuntimeDependencies {
  return {
    policyClient: {
      evaluate: async () => basePolicyDecision()
    },
    memoryClient: {
      getContextCandidates: async () => ({
        schemaVersion: "1.0",
        records: [],
        trace: {
          traceId: randomUUID(),
          correlationId: randomUUID()
        }
      })
    },
    contextAssembler: {
      assembleForMessage: async ({ message }: { message: { text: string } }) => buildAssembledContext(message.text)
    } as never,
    plannerProvider: new SequencePlannerProvider(options.plannerSequence),
    toolRegistry: options.toolRegistry ?? new InMemoryToolRegistry({ preloadBuiltIns: true }),
    servicePrincipal: { principalType: "service", principalId: "service:orchestrator-service" },
    createApprovalRequest: async () => ({ approvalRequestId: `approval:${randomUUID()}` }),
    submitApprovalDecision: async () => ({ state: "approved" }),
    intentSigning: { keyId: "test-k1", secret: "test-signing-secret" },
    issueSystemArtifact: async () => ({
      artifact: {
        schemaVersion: "1.0",
        artifactId: `artifact:${randomUUID()}`,
        intentId: "intent:placeholder",
        intentVersion: "1.0",
        intentPayloadHash: "hash",
        approvalState: "not_required",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        issuedByService: "approval-service",
        approvalRecordId: "approval-record:1",
        policyDecisionId: "decision:1",
        nonce: `nonce:${randomUUID()}`,
        trace: {
          traceId: randomUUID(),
          correlationId: randomUUID()
        },
        signature: {
          algorithm: "hmac-sha256",
          keyId: "local-k1",
          value: "sig"
        },
        tokenVersion: "1.0"
      }
    }),
    executeToolContract: async () => ({
      resultArtifact: {
        status: "completed",
        result: {}
      },
      toolOutput: {}
    })
  };
}

function runBaseInput(deps: GovernedAgentRuntimeDependencies) {
  return {
    deps,
    tenantId: "tenant-local",
    workspaceId: "workspace-local",
    principalContext: basePrincipalContext(),
    trace: {
      traceId: randomUUID(),
      correlationId: randomUUID()
    },
    goal: "Research the topic and summarize."
  };
}

test("child registry is narrowed to the granted tool subset", async () => {
  let seenToolIds: string[] = [];
  const deps = createDeps({
    plannerSequence: [
      {
        parser: (request) => {
          seenToolIds = request.availableTools.map((tool) => tool.toolId);
          return {
            decisionType: "final_response",
            responseText: "Child done."
          };
        }
      }
    ]
  });

  const result = await runSubagent({
    ...runBaseInput(deps),
    allowedToolIds: ["tool.web-search", "tool.memory-search"],
    maxIterations: 1
  });

  assert.equal(result.success, true);
  assert.equal(result.responseText, "Child done.");
  assert.deepEqual(seenToolIds.sort(), ["tool.memory-search", "tool.web-search"]);
  assert.equal(seenToolIds.includes("tool.local-file-read"), false);
  assert.equal(seenToolIds.includes("tool.subagents"), false);
});

test("requesting a tool missing from the parent registry does not grant it", async () => {
  let seenToolIds: string[] = [];
  const parentRegistry = new InMemoryToolRegistry({ preloadBuiltIns: false });
  parentRegistry.register({
    manifest: BUILTIN_TOOL_SPECS["tool.web-search"].manifest,
    registeredBy: { principalType: "service", principalId: "service:orchestrator-service" }
  });
  const deps = createDeps({
    toolRegistry: parentRegistry,
    plannerSequence: [
      {
        parser: (request) => {
          seenToolIds = request.availableTools.map((tool) => tool.toolId);
          return {
            decisionType: "final_response",
            responseText: "Scoped child done."
          };
        }
      }
    ]
  });

  const result = await runSubagent({
    ...runBaseInput(deps),
    allowedToolIds: ["tool.web-search", "tool.memory-search", "tool.subagents"],
    maxIterations: 1
  });

  assert.equal(result.success, true);
  assert.deepEqual(seenToolIds, ["tool.web-search"]);
});

test("depth limit refuses before starting a child run", async () => {
  let plannerCalls = 0;
  const deps = createDeps({
    plannerSequence: [
      {
        parser: () => {
          plannerCalls += 1;
          return {
            decisionType: "final_response",
            responseText: "Should not run."
          };
        }
      }
    ]
  });

  const result = await runSubagent({
    ...runBaseInput(deps),
    depth: 2,
    maxDepth: 2
  });

  assert.equal(result.success, false);
  assert.equal(result.status, "refused");
  assert.equal(result.responseText, "Subagent depth limit reached.");
  assert.equal(plannerCalls, 0);
});

test("simple child run returns the final response result", async () => {
  const deps = createDeps({
    plannerSequence: [
      {
        parser: () => ({
          decisionType: "final_response",
          responseText: "The child summary."
        })
      }
    ]
  });

  const result = await runSubagent({
    ...runBaseInput(deps),
    maxIterations: 1
  });

  assert.equal(result.operation, "spawn");
  assert.equal(result.success, true);
  assert.equal(result.status, "completed");
  assert.equal(result.responseText, "The child summary.");
  assert.equal(result.summary, "The child summary.");
  assert.match(result.subagentId ?? "", /^agent-run:/);
});

