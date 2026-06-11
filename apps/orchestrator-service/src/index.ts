import { randomUUID } from "node:crypto";

import {
  CONTRACT_SCHEMA_VERSION,
  approvedIntentArtifactSchema,
  actionClassSchema,
  agentRunRecordSchema,
  executionIntentSchema,
  type MemoryContextCandidatesResponse,
  policyResourceReferenceSchema,
  toolManifestSchema,
  resolvedPrincipalContextSchema,
  type AgentRunRecord,
  type ApprovedIntentArtifact
} from "@manasvi/contracts";
import { validateExecutionAuthorization } from "@manasvi/executor-sdk";
import {
  InternalTokenService,
  PrincipalResolver,
  buildServicePrincipalReference
} from "@manasvi/auth";
import { EventConsumer, InMemoryDeadLetterStore, RetryableError } from "@manasvi/event-bus";
import { createModelAdapter } from "@manasvi/model-adapter";
import { HttpMemoryClient, buildTenantWorkspaceMemoryNamespace } from "@manasvi/memory-sdk";
import { HttpPolicyClient } from "@manasvi/policy-sdk";
import { ContextAssembler, InMemorySessionStore, type ContextSourceInput } from "@manasvi/session-sdk";
import {
  buildGovernedToolExecutionContract,
  createGovernedToolInvocation,
  createToolResult,
  validateToolInput,
  validateToolOutput
} from "@manasvi/tool-sdk";
import { InMemoryToolRegistry } from "@manasvi/tool-registry";
import { readJsonBody, respondJson, startHttpService } from "@manasvi/service-runtime";
import { z } from "zod";

import { loadOrchestratorServiceConfig } from "./config.js";
import { AdapterBackedPlannerProvider, GovernedAgentRuntime } from "./agent-runtime.js";
import { DurableAgentRunStore } from "./agent-run-store.js";
import { InMemoryPendingClarificationStore } from "./clarification.js";
import { resolveIngressEventSessionId } from "./ingress-event-session.js";
import { buildExecutionIntentFromPolicy } from "./intent-planner.js";
import { registerMcpTools } from "./mcp-tools.js";
import { type HarnessEventResultRecord } from "./model-integration.js";
import { queryPolicyForOrchestration } from "./policy-integration.js";

function memoryRecordToContextSource(input: {
  record: {
    recordId: string;
    memoryClass: string;
    trustClassification: ContextSourceInput["trustClassification"];
    contentType: string;
    content: { text?: string | undefined; data: Record<string, unknown> };
    provenance: {
      sourceType: string;
      sourceId: string;
      sourceRef: string;
      originatingPrincipal?: ContextSourceInput["originatingPrincipal"] | undefined;
      originatingService?: string | undefined;
      createdAt: string;
      linkedSessionId?: string | undefined;
      derivation: {
        derived: boolean;
        derivationType?: string | undefined;
        derivedFromRecordIds: string[];
        derivedFromSourceRefs: string[];
      };
    };
  };
  sessionId: string;
}): ContextSourceInput {
  const sourceType =
    input.record.memoryClass === "UNTRUSTED_EXTERNAL"
      ? "retrieved-web-content"
      : input.record.memoryClass === "ORG_SHARED_TRUSTED"
        ? "shared-memory"
        : input.record.memoryClass === "AUDIT_ACTION_HISTORY"
          ? "risk-annotation"
          : "user-memory";
  const content =
    input.record.content.text ??
    JSON.stringify(input.record.content.data ?? {});
  return {
    sourceType,
    sourceId: input.record.recordId,
    sourceRef: `memory:${input.record.recordId}`,
    content,
    contentCategory: "memory-fact",
    trustClassification: input.record.trustClassification,
    ...(input.record.provenance.originatingPrincipal
      ? { originatingPrincipal: input.record.provenance.originatingPrincipal }
      : {}),
    ...(input.record.provenance.originatingService
      ? { originatingService: input.record.provenance.originatingService }
      : {}),
    observedAt: input.record.provenance.createdAt,
    sessionId: input.sessionId,
    metadata: {
      memoryClass: input.record.memoryClass,
      contentType: input.record.contentType
    },
    transformation: {
      transformed: input.record.provenance.derivation.derived,
      ...(input.record.provenance.derivation.derivationType
        ? { transformType: input.record.provenance.derivation.derivationType }
        : {}),
      derivedFromChunkIds: input.record.provenance.derivation.derivedFromRecordIds,
      derivedFromSourceRefs: input.record.provenance.derivation.derivedFromSourceRefs
    }
  };
}

async function main(): Promise<void> {
  const config = await loadOrchestratorServiceConfig();
  const firstKeyId = Object.keys(config.internalAuthVerificationKeys)[0];
  if (!firstKeyId) {
    throw new Error("internalAuthVerificationKeys must include at least one key");
  }
  if (!config.internalAuthVerificationKeys[firstKeyId]) {
    throw new Error(`Missing secret for key id ${firstKeyId}`);
  }
  const tokenService = new InternalTokenService(
    {
      issuer: config.internalAuthIssuer,
      audience: config.internalAuthAudience,
      keyId: config.internalAuthKeyId,
      secret: config.internalAuthSigningSecret,
      ttlSeconds: 120
    },
    {
      issuer: config.internalAuthIssuer,
      audience: config.internalAuthAudience,
      secretsByKeyId: config.internalAuthVerificationKeys
    }
  );
  const principalResolver = new PrincipalResolver(tokenService);
  const sessionStore = new InMemorySessionStore();
  const contextAssembler = new ContextAssembler(sessionStore, {
    recentMessageLimit: config.sessionRecentMessageLimit
  });
  const servicePrincipal = buildServicePrincipalReference(config.serviceName);
  const policyClient = new HttpPolicyClient({
    baseUrl: config.policyServiceBaseUrl,
    getAuthToken: () =>
      tokenService.issueToken({
        caller: servicePrincipal,
        scopes: ["policy.evaluate", "service:orchestrator"]
      })
  });
  const memoryClient = new HttpMemoryClient({
    baseUrl: config.memoryServiceBaseUrl,
    getAuthToken: () =>
      tokenService.issueToken({
        caller: servicePrincipal,
        scopes: ["memory.read", "memory.write", "memory.promote", "service:orchestrator"],
        tenantId: "tenant-local",
        workspaceId: "workspace-local"
      })
  });
  const modelAdapter = createModelAdapter({
    mode: config.modelAdapterMode,
    model: config.plannerModel,
    timeoutMs: config.modelAdapterTimeoutMs,
    ...(config.openAiApiKey ? { openAiApiKey: config.openAiApiKey } : {}),
    ...(config.anthropicApiKey ? { anthropicApiKey: config.anthropicApiKey } : {}),
    ...(config.deepseekApiKey ? { deepseekApiKey: config.deepseekApiKey } : {}),
    openAiBaseUrl: config.openAiBaseUrl,
    ollamaBaseUrl: config.ollamaBaseUrl,
    anthropicBaseUrl: config.anthropicBaseUrl,
    deepseekBaseUrl: config.deepseekBaseUrl
  });
  const harnessEventResults = new Map<string, HarnessEventResultRecord>();
  const executionIntents = new Map<string, z.infer<typeof executionIntentSchema>>();
  const toolRegistry = new InMemoryToolRegistry({ preloadBuiltIns: true });

  // Register MCP tools discovered from the execution manager. They are governed
  // exactly like built-in tools (policy/intent/approval); execution is routed
  // back to the execution manager's MCP host.
  await registerMcpTools({
    executionManagerBaseUrl: config.executionManagerBaseUrl,
    toolRegistry,
    servicePrincipal: { principalId: `service:${config.serviceName}`, principalType: "service" }
  });

  const harnessResultTtlMs = config.harnessEventResultTtlSeconds * 1000;

  const upsertHarnessEventResult = (record: HarnessEventResultRecord): void => {
    harnessEventResults.set(record.eventId, record);
    const cutoff = Date.now() - harnessResultTtlMs;
    for (const [eventId, existing] of harnessEventResults.entries()) {
      if (new Date(existing.completedAt).getTime() < cutoff) {
        harnessEventResults.delete(eventId);
      }
    }
  };
  const deadLetterStore = new InMemoryDeadLetterStore();
  const pendingApprovalByConversation = new Map<string, { messageText: string; approvalRequestId?: string }>();
  const agentRunStore = new DurableAgentRunStore(
    config.agentRunStoreFile ? { filePath: config.agentRunStoreFile } : {}
  );
  await agentRunStore.load();
  const toCompactJson = (value: unknown): string => {
    try {
      const raw = JSON.stringify(value);
      return raw.length > 600 ? `${raw.slice(0, 597)}...` : raw;
    } catch {
      return String(value);
    }
  };
  const approvalMetadataFromRun = (run: AgentRunRecord): { approvalRequestId?: string; intentId?: string } => {
    const latestApprovalObservation = [...run.observations]
      .reverse()
      .find((observation) => observation.type === "approval_outcome");
    return {
      ...(latestApprovalObservation && typeof latestApprovalObservation.data.approvalRequestId === "string"
        ? { approvalRequestId: latestApprovalObservation.data.approvalRequestId }
        : {}),
      ...(latestApprovalObservation && typeof latestApprovalObservation.data.intentId === "string"
        ? { intentId: latestApprovalObservation.data.intentId }
        : {})
    };
  };

  const appendTransition = (
    run: AgentRunRecord,
    to: AgentRunRecord["state"],
    reason: string,
    metadata: Record<string, unknown> = {}
  ): AgentRunRecord["transitions"][number] => ({
    at: new Date().toISOString(),
    from: run.state,
    to,
    reason,
    metadata
  });

  const createRunObservation = (input: {
    type: AgentRunRecord["observations"][number]["type"];
    summary: string;
    trustClassification: AgentRunRecord["observations"][number]["trustClassification"];
    data: Record<string, unknown>;
    trace: AgentRunRecord["trace"];
  }): AgentRunRecord["observations"][number] => ({
    observationId: `obs:${randomUUID()}`,
    type: input.type,
    summary: input.summary,
    trustClassification: input.trustClassification,
    data: input.data,
    trace: input.trace,
    createdAt: new Date().toISOString()
  });

  const persistAwaitingApprovalRun = async (run: AgentRunRecord, conversationKey?: string): Promise<void> => {
    if (run.outcome.status !== "awaiting_approval") return;
    const metadata = approvalMetadataFromRun(run);
    await agentRunStore.persistRun({
      run,
      status: "awaiting_approval",
      ...(conversationKey ? { conversationKey } : {}),
      ...(metadata.approvalRequestId ? { approvalRequestId: metadata.approvalRequestId } : {}),
      ...(metadata.intentId ? { pendingIntentId: metadata.intentId } : {})
    });
  };

  const resumeAgentRun = async (input: {
    runId?: string;
    approvalRequestId?: string;
    decision: "approved" | "rejected";
    artifact?: ApprovedIntentArtifact;
    decidedBy: AgentRunRecord["principalContext"]["actor"];
    reason?: string;
  }): Promise<AgentRunRecord> => {
    const stored = input.runId
      ? agentRunStore.getByRunId(input.runId)
      : input.approvalRequestId
        ? agentRunStore.getByApprovalRequestId(input.approvalRequestId)
        : undefined;
    if (!stored) {
      throw new Error("AGENT_RUN_NOT_FOUND");
    }
    if (stored.status !== "awaiting_approval") {
      throw new Error(`AGENT_RUN_NOT_AWAITING_APPROVAL:${stored.status}`);
    }
    const metadata = approvalMetadataFromRun(stored.run);
    const approvalRequestId = input.approvalRequestId ?? stored.approvalRequestId ?? metadata.approvalRequestId;
    const pendingIntentId = stored.pendingIntentId ?? metadata.intentId;
    const intent = stored.run.intents.find((candidate) => candidate.intentId === pendingIntentId);
    if (!approvalRequestId || !pendingIntentId || !intent) {
      throw new Error("AGENT_RUN_PENDING_APPROVAL_METADATA_MISSING");
    }

    if (input.decision === "rejected") {
      const now = new Date().toISOString();
      const nextIntents = stored.run.intents.map((candidate) =>
        candidate.intentId === intent.intentId
          ? executionIntentSchema.parse({
              ...candidate,
              approval: {
                ...candidate.approval,
                state: "rejected",
                approvalRequestId
              },
              lifecycle: "rejected",
              updatedAt: now
            })
          : candidate
      );
      const nextRun = agentRunRecordSchema.parse({
        ...stored.run,
        state: "halted_denied",
        transitions: [
          ...stored.run.transitions,
          appendTransition(stored.run, "halted_denied", "approval_rejected_on_resume", {
            intentId: intent.intentId,
            approvalRequestId
          })
        ],
        intents: nextIntents,
        outcome: {
          status: "halted_denied",
          reasonCode: "APPROVAL_REJECTED",
          responseText: "Requested action was rejected during approval."
        },
        updatedAt: now
      });
      await agentRunStore.persistRun({ run: nextRun, status: "halted_denied", approvalRequestId, pendingIntentId });
      return nextRun;
    }

    const decisionResult = input.artifact
      ? { state: "approved" as const, artifact: input.artifact }
      : await submitApprovalDecision({
          intent,
          approvalRequestId,
          decision: "approved"
        });
    const artifact = approvedIntentArtifactSchema.parse(decisionResult.artifact);
    const now = new Date().toISOString();
    const approvedIntent = executionIntentSchema.parse({
      ...intent,
      approval: {
        ...intent.approval,
        state: "approved",
        approvedBy: input.decidedBy,
        approvedAt: now,
        approvalRequestId
      },
      lifecycle: "execution_authorized",
      updatedAt: now
    });
    const authCheck = validateExecutionAuthorization({
      intent: approvedIntent,
      artifact,
      verificationSecretsByKeyId: config.approvalVerificationKeys,
      intentVerificationSecretsByKeyId: { [config.intentSigningKeyId]: config.intentSigningSecret },
      now: new Date()
    });
    if (!authCheck.ok) {
      throw new Error(`APPROVAL_ARTIFACT_INVALID:${authCheck.code ?? "UNKNOWN"}:${authCheck.message ?? ""}`);
    }

    const policyDecision = await queryPolicyForOrchestration(policyClient, {
      principalContext: stored.run.principalContext,
      actionClass: approvedIntent.snapshot.action.actionClass,
      actionId: approvedIntent.snapshot.action.actionId,
      resource: approvedIntent.snapshot.target,
      requestedCapabilities: approvedIntent.snapshot.requiredCapabilities,
      tenantId: approvedIntent.snapshot.tenantId,
      workspaceId: approvedIntent.snapshot.workspaceId,
      trace: approvedIntent.snapshot.trace,
      ...(approvedIntent.snapshot.originSessionId ? { sessionId: approvedIntent.snapshot.originSessionId } : {}),
      riskFlags: approvedIntent.snapshot.risk.reasons,
      riskDeclaredLevel: approvedIntent.snapshot.risk.level
    });
    if (policyDecision.decision === "DENY") {
      const deniedRun = agentRunRecordSchema.parse({
        ...stored.run,
        state: "halted_denied",
        transitions: [
          ...stored.run.transitions,
          appendTransition(stored.run, "halted_denied", "resume_policy_denied", {
            intentId: approvedIntent.intentId,
            approvalRequestId,
            reasonCodes: policyDecision.reasonCodes
          })
        ],
        outcome: {
          status: "halted_denied",
          reasonCode: "RESUME_POLICY_DENIED",
          responseText: "I could not resume the approved action because policy now denies it."
        },
        updatedAt: new Date().toISOString()
      });
      await agentRunStore.persistRun({ run: deniedRun, status: "halted_denied", approvalRequestId, pendingIntentId });
      return deniedRun;
    }

    const toolId =
      typeof approvedIntent.snapshot.target.attributes.toolId === "string"
        ? approvedIntent.snapshot.target.attributes.toolId
        : approvedIntent.snapshot.action.toolRef;
    if (!toolId) {
      throw new Error("RESUME_TOOL_ID_MISSING");
    }
    const toolEntry = toolRegistry.resolve(toolId);
    if (!toolEntry) {
      throw new Error(`RESUME_TOOL_NOT_REGISTERED:${toolId}`);
    }
    const invocation = createGovernedToolInvocation({
      toolId: toolEntry.toolId,
      toolVersion: toolEntry.version,
      tenantId: approvedIntent.snapshot.tenantId,
      workspaceId: approvedIntent.snapshot.workspaceId,
      actor: approvedIntent.snapshot.actor,
      caller: approvedIntent.snapshot.caller,
      ...(approvedIntent.snapshot.originSessionId ? { sessionId: approvedIntent.snapshot.originSessionId } : {}),
      input: approvedIntent.snapshot.action.parameters,
      requestedSecretRefs: toolEntry.manifest.runtimeHints.declaredSecretRefs,
      trace: approvedIntent.snapshot.trace
    });
    const contract = buildGovernedToolExecutionContract({
      manifest: toolEntry.manifest,
      invocation,
      intent: approvedIntent,
      artifact,
      trace: approvedIntent.snapshot.trace
    });
    const execution = await executeToolContract(contract, false);
    const executionStatus = execution.resultArtifact?.status ?? "failed";
    const executionData = execution.toolOutput ?? execution.resultArtifact?.result ?? {};
    if (execution.toolOutput) {
      validateToolOutput(toolEntry.toolId, execution.toolOutput);
    }
    const nextState = executionStatus === "completed" ? "completed" : "failed";
    const nextRun = agentRunRecordSchema.parse({
      ...stored.run,
      state: nextState,
      transitions: [
        ...stored.run.transitions,
        appendTransition(stored.run, "awaiting_execution", "approval_resume_execution_requested", {
          intentId: approvedIntent.intentId,
          approvalRequestId,
          policyDecision: policyDecision.decision
        }),
        {
          at: new Date().toISOString(),
          from: "awaiting_execution",
          to: nextState,
          reason: executionStatus === "completed" ? "approval_resume_execution_completed" : "approval_resume_execution_failed",
          metadata: {
            intentId: approvedIntent.intentId,
            executionStatus
          }
        }
      ],
      intents: stored.run.intents.map((candidate) =>
        candidate.intentId === approvedIntent.intentId ? approvedIntent : candidate
      ),
      observations: [
        ...stored.run.observations,
        createRunObservation({
          type: executionStatus === "completed" ? "tool_result" : "execution_result",
          summary: executionStatus === "completed" ? "Approved tool execution completed" : "Approved execution completed with failure",
          trustClassification: "MODEL_INTERMEDIATE",
          data: {
            toolId: toolEntry.toolId,
            executionStatus,
            output: executionData
          },
          trace: approvedIntent.snapshot.trace
        })
      ],
      outcome:
        executionStatus === "completed"
          ? {
              status: "completed",
              responseText: "Approved action completed."
            }
          : {
              status: "failed",
              reasonCode: "APPROVED_EXECUTION_FAILED",
              responseText: "The approved action was resumed but execution failed."
            },
      updatedAt: new Date().toISOString()
    });
    await agentRunStore.persistRun({
      run: nextRun,
      status: executionStatus === "completed" ? "completed" : "failed",
      approvalRequestId,
      pendingIntentId
    });
    return nextRun;
  };
  const consumer = new EventConsumer({
    deadLetterStore,
    maxAttempts: config.maxEventHandlerAttempts,
    requireSignedInternalEvents: config.requireSignedInternalEvents,
    signingSecretsByKeyId: config.eventSigningSecretsByKeyId
  });

  consumer.subscribe("ingress.external_message.received", async (event, context) => {
    const ingressSessionId = resolveIngressEventSessionId(event.session);
    const principalContext = resolvedPrincipalContextSchema.parse({
      caller: servicePrincipal,
      actor: event.actor,
      origin: event.channel,
      tenantId: event.tenantId,
      workspaceId: event.workspaceId,
      authnStrength: "strong",
      authenticated: true,
      scopes: []
    });
    const decision = await queryPolicyForOrchestration(policyClient, {
      principalContext,
      actionClass: "invoke",
      actionId: "orchestration.ingress-event.plan",
      resource: {
        resourceClass: "agent-definition",
        resourceId: "agent:default-planner",
        tenantId: event.tenantId,
        workspaceId: event.workspaceId,
        attributes: {}
      },
      requestedCapabilities: ["agent.invoke"],
      tenantId: event.tenantId,
      workspaceId: event.workspaceId,
      trace: event.trace,
      ...(ingressSessionId ? { sessionId: ingressSessionId } : {}),
      riskFlags: event.risk.reasons
    });
    if (decision.decision !== "ALLOW" && decision.decision !== "CONDITIONAL_ALLOW") {
      console.log(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          service: "orchestrator-service",
          message: "Policy blocked orchestration for ingress event",
          eventId: event.eventId,
          decision: decision.decision,
          reasonCodes: decision.reasonCodes,
          auditRecordId: decision.auditRecordId
        })
      );
      return;
    }
    const payload = event.payload as { text?: string };
    if (!payload.text || payload.text.length === 0) {
      throw new RetryableError("Empty text payload is retryable while upstream normalizer settles");
    }
    const conversationKey = [
      event.tenantId,
      event.workspaceId,
      event.actor.principalId,
      event.channel.principalId
    ].join("|");
    const isApprovalReply = /^(yes|y|approve|approved|ok|okay|confirm)$/i.test(payload.text.trim());
    const isApprovalReject = /^(no|n|deny|denied|reject|rejected|cancel)$/i.test(payload.text.trim());
    const pendingApproval =
      agentRunStore.getAwaitingByConversationKey(conversationKey) ??
      (() => {
        const legacy = pendingApprovalByConversation.get(conversationKey);
        return legacy?.approvalRequestId ? agentRunStore.getByApprovalRequestId(legacy.approvalRequestId) : undefined;
      })();
    let run;
    try {
      if ((isApprovalReply || isApprovalReject) && pendingApproval) {
        run = await resumeAgentRun({
          runId: pendingApproval.runId,
          ...(pendingApproval.approvalRequestId ? { approvalRequestId: pendingApproval.approvalRequestId } : {}),
          decision: isApprovalReply ? "approved" : "rejected",
          decidedBy: principalContext.actor
        });
      } else {
        run = await agentRuntime.runTurn({
          tenantId: event.tenantId,
          workspaceId: event.workspaceId,
          messageText: payload.text,
          principalContext,
          trace: {
            traceId: event.trace.traceId,
            correlationId: event.trace.correlationId,
            ...(event.trace.parentTraceId ? { parentTraceId: event.trace.parentTraceId } : {})
          },
          ...(ingressSessionId ? { sessionId: ingressSessionId } : {}),
          config: {
            maxIterations: config.agentLoopMaxIterations,
            maxConsecutiveFailures: config.agentLoopMaxConsecutiveFailures,
            maxSubagentDepth: config.agentLoopMaxSubagentDepth,
            maxSubagentsPerTurn: config.agentLoopMaxSubagentsPerTurn,
            maxSubagentIterations: config.agentLoopMaxSubagentIterations,
            strictPlannerParsing: config.agentLoopStrictPlannerParsing
          }
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      upsertHarnessEventResult({
        eventId: event.eventId,
        status: "failed",
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        errorMessage: `AGENT_RUNTIME_ERROR: ${message}`,
        responseText: "I hit an internal runtime dependency error while processing your request.",
        traceId: event.trace.traceId,
        correlationId: event.trace.correlationId,
        sessionId: ingressSessionId ?? `session:unknown:${event.eventId}`,
        contextTraceId: `ctx-trace:error:${event.eventId}`,
        policyDecision: decision.decision,
        policyReasonCodes: decision.reasonCodes,
        ...(decision.auditRecordId ? { auditRecordId: decision.auditRecordId } : {}),
        principal: {
          callerPrincipalId: principalContext.caller.principalId,
          actorPrincipalId: principalContext.actor.principalId
        },
        context: {
          includedChunkCount: 0,
          excludedChunkCount: 0,
          includedChunks: [],
          trustClassifications: ["CONTROL_TRUSTED"]
        }
      });
      console.log(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "error",
          service: "orchestrator-service",
          message: "Agent runtime failed while processing ingress event",
          eventId: event.eventId,
          traceId: event.trace.traceId,
          correlationId: event.trace.correlationId,
          error: message
        })
      );
      return;
    }

    const contextLoaded = run.transitions.find((transition) => transition.to === "context_loaded");
    const contextTraceId =
      contextLoaded && typeof contextLoaded.metadata.contextTraceId === "string"
        ? contextLoaded.metadata.contextTraceId
        : `ctx-trace:unavailable:${event.eventId}`;
    const includedChunkCount =
      contextLoaded && typeof contextLoaded.metadata.chunks === "number"
        ? contextLoaded.metadata.chunks
        : 0;
    const lastPolicyObservation = [...run.observations]
      .reverse()
      .find((observation) => observation.type === "policy_decision");
    const lastRuntimeFailure = [...run.observations]
      .reverse()
      .find((observation) => observation.type === "runtime_failure");
    const policyDecision =
      lastPolicyObservation && typeof lastPolicyObservation.data.decision === "string"
        ? lastPolicyObservation.data.decision
        : decision.decision;
    const policyReasonCodes =
      lastPolicyObservation && Array.isArray(lastPolicyObservation.data.reasonCodes)
        ? lastPolicyObservation.data.reasonCodes.filter((value): value is string => typeof value === "string")
        : decision.reasonCodes;
    const runtimeFailureReason =
      lastRuntimeFailure && typeof lastRuntimeFailure.data.reason === "string"
        ? lastRuntimeFailure.data.reason
        : undefined;
    const errorMessage =
      run.outcome.status === "completed"
        ? undefined
        : runtimeFailureReason
          ? `${run.outcome.reasonCode ?? "RUNTIME_FAILURE"}: ${runtimeFailureReason}`
          : run.outcome.reasonCode ?? run.outcome.responseText ?? `agent runtime ended with status ${run.outcome.status}`;
    const latestApprovalObservation = [...run.observations]
      .reverse()
      .find((observation) => observation.type === "approval_outcome");
    if (run.outcome.status === "awaiting_approval") {
      await persistAwaitingApprovalRun(run, conversationKey);
      pendingApprovalByConversation.set(conversationKey, {
        messageText: run.userMessage,
        ...(latestApprovalObservation && typeof latestApprovalObservation.data.approvalRequestId === "string"
          ? { approvalRequestId: latestApprovalObservation.data.approvalRequestId }
          : {})
      });
    } else {
      pendingApprovalByConversation.delete(conversationKey);
    }

    upsertHarnessEventResult({
      eventId: event.eventId,
      status:
        run.outcome.status === "completed"
          ? "completed"
          : run.outcome.status === "awaiting_clarification"
            ? "awaiting_clarification"
          : run.outcome.status === "awaiting_approval"
            ? "awaiting_approval"
            : "failed",
      createdAt: run.createdAt,
      completedAt: run.updatedAt,
      ...(errorMessage ? { errorMessage } : {}),
      ...(run.outcome.responseText ? { responseText: run.outcome.responseText } : {}),
      traceId: event.trace.traceId,
      correlationId: event.trace.correlationId,
      sessionId: run.session.sessionId,
      contextTraceId,
      policyDecision,
      policyReasonCodes,
      ...(decision.auditRecordId ? { auditRecordId: decision.auditRecordId } : {}),
      principal: {
        callerPrincipalId: principalContext.caller.principalId,
        actorPrincipalId: principalContext.actor.principalId
      },
      context: {
        includedChunkCount,
        excludedChunkCount: 0,
        includedChunks: [],
        trustClassifications: Array.from(new Set(run.observations.map((observation) => observation.trustClassification)))
      }
    });

    const successfulToolObservations = run.observations.filter((observation) => {
      if (observation.type !== "tool_result") {
        return false;
      }
      const data = observation.data as Record<string, unknown>;
      return data.executionStatus === "completed";
    });
    for (const observation of successfulToolObservations) {
      const data = observation.data as Record<string, unknown>;
      const toolId = typeof data.toolId === "string" ? data.toolId : "unknown-tool";
      const output = "output" in data ? data.output : data;
      await contextAssembler.assembleForMessage({
        message: {
          messageId: `agent-message:${randomUUID()}`,
          text: `Tool ${toolId} completed successfully. Output: ${toCompactJson(output)}`,
          sender: servicePrincipal,
          trustClassification: "MODEL_INTERMEDIATE",
          sourceRef: "orchestrator:tool-result",
          createdAt: new Date().toISOString()
        },
        sessionResolve: {
          tenantId: event.tenantId,
          workspaceId: event.workspaceId,
          isolationMode: "per_user_isolated",
          sessionType: "user_interaction",
          owner: principalContext.actor,
          createdBy: servicePrincipal,
          participants: [principalContext.caller],
          explicitSessionId: run.session.sessionId,
          resolutionHint: principalContext.actor.principalId
        },
        trace: {
          traceId: event.trace.traceId,
          correlationId: event.trace.correlationId,
          ...(event.trace.parentTraceId ? { parentTraceId: event.trace.parentTraceId } : {})
        }
      });
    }

    if (run.outcome.responseText && run.outcome.responseText.trim().length > 0) {
      await contextAssembler.assembleForMessage({
        message: {
          messageId: `agent-message:${randomUUID()}`,
          text: run.outcome.responseText,
          sender: servicePrincipal,
          trustClassification: "MODEL_INTERMEDIATE",
          sourceRef: "orchestrator:assistant-response",
          createdAt: new Date().toISOString()
        },
        sessionResolve: {
          tenantId: event.tenantId,
          workspaceId: event.workspaceId,
          isolationMode: "per_user_isolated",
          sessionType: "user_interaction",
          owner: principalContext.actor,
          createdBy: servicePrincipal,
          participants: [principalContext.caller],
          explicitSessionId: run.session.sessionId,
          resolutionHint: principalContext.actor.principalId
        },
        trace: {
          traceId: event.trace.traceId,
          correlationId: event.trace.correlationId,
          ...(event.trace.parentTraceId ? { parentTraceId: event.trace.parentTraceId } : {})
        }
      });
    }

    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "info",
        service: "orchestrator-service",
        message: "Consumed ingress external message event",
        eventId: event.eventId,
        eventType: event.eventType,
        tenantId: event.tenantId,
        workspaceId: event.workspaceId,
        trustClassification: event.trust.classification,
        sourceType: event.source.sourceType,
        sourceId: event.source.sourceId,
        callerPrincipalId: principalContext.caller.principalId,
        actorPrincipalId: principalContext.actor.principalId,
        sessionId: run.session.sessionId,
        contextTraceId,
        includedChunkCount,
        runtimeState: run.state,
        outcome: run.outcome.status,
        traceId: event.trace.traceId,
        correlationId: event.trace.correlationId,
        attempt: context.attempt
      })
    );
  });

  const planRequestSchema = z.object({
    tenantId: z.string().min(1),
    workspaceId: z.string().min(1),
    messageText: z.string().min(1),
    sessionId: z.string().min(1).optional(),
    actionId: z.string().min(1).default("orchestration.plan.invoke-agent"),
    riskFlags: z.array(z.string().min(1)).default([])
  });
  const intentCreationSchema = z.object({
    tenantId: z.string().min(1),
    workspaceId: z.string().min(1),
    sessionId: z.string().min(1).optional(),
    action: z.object({
      actionId: z.string().min(1),
      actionClass: actionClassSchema,
      operation: z.string().min(1),
      toolRef: z.string().min(1).optional(),
      parameters: z.record(z.unknown()).default({})
    }),
    target: policyResourceReferenceSchema,
    requiredCapabilities: z.array(z.string().min(1)).default([]),
    riskFlags: z.array(z.string().min(1)).default([]),
    riskDeclaredLevel: z.enum(["low", "medium", "high", "critical"]).optional(),
    idempotencyKey: z.string().min(1).optional()
  });
  const approvalDecisionSchema = z.object({
    intentId: z.string().min(1),
    approvalRequestId: z.string().min(1),
    decision: z.enum(["approved", "rejected"]),
    reason: z.string().min(1).optional()
  });
  const registerToolSchema = z.object({
    manifest: toolManifestSchema
  });
  const updateToolStatusSchema = z.object({
    toolId: z.string().min(1),
    version: z.string().min(1),
    status: z.enum(["enabled", "disabled", "deprecated"])
  });
  const invokeToolSchema = z.object({
    tenantId: z.string().min(1),
    workspaceId: z.string().min(1),
    toolId: z.string().min(1),
    toolVersion: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    input: z.record(z.unknown()),
    requestedSecretRefs: z.array(z.string().min(1)).default([]),
    riskFlags: z.array(z.string().min(1)).default([]),
    dryRun: z.boolean().default(false)
  });
  const agentTurnRequestSchema = z.object({
    tenantId: z.string().min(1),
    workspaceId: z.string().min(1),
    messageText: z.string().min(1),
    sessionId: z.string().min(1).optional(),
    maxIterations: z.number().int().positive().max(20).optional(),
    maxConsecutiveFailures: z.number().int().positive().max(10).optional(),
    maxSubagentDepth: z.number().int().nonnegative().max(5).optional(),
    maxSubagentsPerTurn: z.number().int().positive().max(10).optional(),
    maxSubagentIterations: z.number().int().positive().max(4).optional(),
    strictPlannerParsing: z.boolean().optional(),
    approvalSimulation: z.enum(["pending", "approved", "rejected"]).optional()
  });
  const agentRunResumeRequestSchema = z.object({
    runId: z.string().min(1).optional(),
    approvalRequestId: z.string().min(1).optional(),
    decision: z.enum(["approved", "rejected"]),
    reason: z.string().min(1).optional(),
    artifact: approvedIntentArtifactSchema.optional()
  }).refine((value) => Boolean(value.runId || value.approvalRequestId), {
    message: "runId or approvalRequestId is required"
  });

  const issueServiceToken = (scopes: string[]): string =>
    tokenService.issueToken({
      caller: servicePrincipal,
      scopes
    });

  const createApprovalRequest = async (intent: z.infer<typeof executionIntentSchema>) => {
    const response = await fetch(`${config.approvalServiceBaseUrl}/approvals/requests`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${issueServiceToken(["approval.request.create", "service:orchestrator"])}`
      },
      body: JSON.stringify({
        intent
      })
    });
    if (!response.ok) {
      throw new Error(`Approval request creation failed with status ${response.status}: ${await response.text()}`);
    }
    const body = await response.json() as { request: { approvalRequestId: string } };
    return body.request;
  };

  const issueSystemArtifact = async (intent: z.infer<typeof executionIntentSchema>) => {
    const response = await fetch(`${config.approvalServiceBaseUrl}/approvals/artifacts/issue-system`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${issueServiceToken(["approval.artifact.issue", "service:orchestrator"])}`
      },
      body: JSON.stringify({
        intent,
        reason: "policy_no_human_approval_required"
      })
    });
    if (!response.ok) {
      throw new Error(`System artifact issuance failed with status ${response.status}: ${await response.text()}`);
    }
    return response.json();
  };
  const submitApprovalDecision = async (input: {
    intent: z.infer<typeof executionIntentSchema>;
    approvalRequestId: string;
    decision: "approved" | "rejected";
  }) => {
    const traceNow = {
      traceId: randomUUID(),
      correlationId: randomUUID()
    };
    const response = await fetch(`${config.approvalServiceBaseUrl}/approvals/requests/decision`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${issueServiceToken(["approval.request.decide", "service:orchestrator"])}`
      },
      body: JSON.stringify({
        approvalRequestId: input.approvalRequestId,
        intent: input.intent,
        decision: {
          decision: input.decision,
          decidedBy: servicePrincipal,
          decidedAt: new Date().toISOString(),
          trace: traceNow
        }
      })
    });
    if (!response.ok) {
      throw new Error(`Approval decision submission failed with status ${response.status}: ${await response.text()}`);
    }
    const body = await response.json() as {
      request?: { state?: "approved" | "rejected" };
      artifact?: unknown;
    };
    return {
      state: body.request?.state === "rejected" ? "rejected" : "approved",
      ...(body.artifact ? { artifact: approvedIntentArtifactSchema.parse(body.artifact) } : {})
    } as const;
  };

  const executeToolContract = async (contract: ReturnType<typeof buildGovernedToolExecutionContract>, dryRun: boolean) => {
    const response = await fetch(`${config.executionManagerBaseUrl}/execution/execute-tool-contract`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${issueServiceToken(["execution.intent.execute", "service:orchestrator"])}`
      },
      body: JSON.stringify({
        contract,
        dryRun
      })
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`Tool execution failed with status ${response.status}: ${JSON.stringify(body)}`);
    }
    return body;
  };
  const plannerProvider = new AdapterBackedPlannerProvider(modelAdapter);
  const pendingClarifications = new InMemoryPendingClarificationStore();
  const agentRuntime = new GovernedAgentRuntime({
    policyClient,
    memoryClient,
    contextAssembler,
    plannerProvider,
    toolRegistry,
    servicePrincipal,
    createApprovalRequest,
    submitApprovalDecision,
    issueSystemArtifact,
    executeToolContract,
    pendingClarifications,
    intentSigning: {
      keyId: config.intentSigningKeyId,
      secret: config.intentSigningSecret
    }
  });

  await startHttpService({
    config,
    serviceName: "orchestrator-service",
    serviceVersion: config.serviceVersion,
    readinessChecks: [
      { name: "config_loaded", check: async () => ({ ok: true }) },
      { name: "planner_runtime_initialized", check: async () => ({ ok: true }) }
    ],
    handleRequest: async ({ req, res, trace, logger }) => {
      if (req.method === "GET" && req.url === "/") {
        respondJson(res, 200, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          service: config.serviceName,
          plane: "orchestration",
          trace
        });
        return true;
      }

      // ── Admin endpoints (no auth — local dashboard use only) ──────────────
      if (req.method === "GET" && req.url?.startsWith("/admin/sessions")) {
        const url = new URL(req.url, "http://localhost");
        const limit = parseInt(url.searchParams.get("limit") ?? "50", 10);
        const sessions = await sessionStore.listSessions({ limit: Math.min(limit, 200) });
        respondJson(res, 200, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          sessions,
          count: sessions.length
        });
        return true;
      }

      if (req.method === "GET" && req.url?.startsWith("/admin/tools")) {
        const url = new URL(req.url, "http://localhost");
        const status = url.searchParams.get("status") ?? undefined;
        const tools = toolRegistry.metadataExplorer(status ? { status: status as "enabled" | "disabled" } : {});
        respondJson(res, 200, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          tools,
          count: tools.length
        });
        return true;
      }
      // ─────────────────────────────────────────────────────────────────────

      if (req.method === "GET" && req.url?.startsWith("/tools/metadata")) {
        const principal = principalResolver.resolveFromHttpHeaders(req.headers, {
          requireAuthentication: true,
          allowActorOverride: false
        });
        if (!principal.ok) {
          respondJson(res, principal.statusCode ?? 401, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            errorCode: principal.errorCode
          });
          return true;
        }
        const url = new URL(req.url, "http://localhost");
        const toolId = url.searchParams.get("toolId");
        const version = url.searchParams.get("version");
        if (toolId) {
          const entry = toolRegistry.resolve(toolId, version ?? undefined);
          if (!entry) {
            respondJson(res, 404, {
              schemaVersion: CONTRACT_SCHEMA_VERSION,
              error: "tool not found"
            });
            return true;
          }
          respondJson(res, 200, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            tool: entry,
            explorer: toolRegistry.metadataExplorer().find((item) => item.toolId === entry.toolId && item.version === entry.version)
          });
          return true;
        }
        const statusParam = url.searchParams.get("status");
        const status =
          statusParam === "registered" || statusParam === "enabled" || statusParam === "disabled" || statusParam === "deprecated"
            ? statusParam
            : undefined;
        respondJson(res, 200, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          count: toolRegistry.list({ ...(status ? { status } : {}) }).length,
          tools: toolRegistry.metadataExplorer({ ...(status ? { status } : {}) })
        });
        return true;
      }
      if (req.method === "POST" && req.url === "/tools/register") {
        const principal = principalResolver.resolveFromHttpHeaders(req.headers, {
          requireAuthentication: true,
          allowActorOverride: true
        });
        if (!principal.ok || !principal.context) {
          respondJson(res, principal.statusCode ?? 401, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: principal.errorCode
          });
          return true;
        }
        const incoming = registerToolSchema.parse(await readJsonBody(req));
        const entry = toolRegistry.register({
          manifest: incoming.manifest,
          registeredBy: principal.context.actor
        });
        logger.info("Tool registered", {
          toolId: entry.toolId,
          version: entry.version,
          actionClass: entry.manifest.actionClass,
          sideEffectClass: entry.manifest.sideEffectClass,
          traceId: trace.traceId,
          correlationId: trace.correlationId
        });
        respondJson(res, 201, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          accepted: true,
          entry
        });
        return true;
      }
      if (req.method === "POST" && req.url === "/tools/status") {
        const principal = principalResolver.resolveFromHttpHeaders(req.headers, {
          requireAuthentication: true,
          allowActorOverride: true
        });
        if (!principal.ok) {
          respondJson(res, principal.statusCode ?? 401, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: principal.errorCode
          });
          return true;
        }
        const incoming = updateToolStatusSchema.parse(await readJsonBody(req));
        const entry = toolRegistry.setStatus(incoming);
        respondJson(res, 200, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          accepted: true,
          entry
        });
        return true;
      }
      if (req.method === "POST" && req.url === "/tools/invoke") {
        const principal = principalResolver.resolveFromHttpHeaders(req.headers, {
          requireAuthentication: true,
          allowActorOverride: true
        });
        if (!principal.ok || !principal.context) {
          respondJson(res, principal.statusCode ?? 401, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: principal.errorCode
          });
          return true;
        }
        const incoming = invokeToolSchema.parse(await readJsonBody(req));
        const registryEntry = toolRegistry.resolve(incoming.toolId, incoming.toolVersion);
        if (!registryEntry) {
          respondJson(res, 404, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: "TOOL_NOT_REGISTERED"
          });
          return true;
        }
        if (registryEntry.status !== "enabled") {
          respondJson(res, 409, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: "TOOL_NOT_ENABLED"
          });
          return true;
        }
        let validatedInput: Record<string, unknown>;
        try {
          validatedInput = validateToolInput(registryEntry.toolId, incoming.input);
        } catch (error) {
          const result = createToolResult({
            invocationId: `tool-invocation:invalid:${Date.now()}`,
            toolId: registryEntry.toolId,
            toolVersion: registryEntry.version,
            status: "validation_failed",
            output: {},
            error: {
              code: "TOOL_INPUT_VALIDATION_FAILED",
              message: error instanceof Error ? error.message : "invalid tool input"
            },
            provenance: {
              source: "orchestrator-service",
              trustClassification: "CONTROL_TRUSTED"
            },
            runtime: {},
            trace
          });
          respondJson(res, 422, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            result
          });
          return true;
        }
        const decision = await queryPolicyForOrchestration(policyClient, {
          principalContext: principal.context,
          actionClass: registryEntry.manifest.policyBinding.policyActionClass,
          actionId: `tool.invoke.${registryEntry.toolId}`,
          resource: {
            ...registryEntry.manifest.policyBinding.resource,
            tenantId: incoming.tenantId,
            workspaceId: incoming.workspaceId,
            attributes: {
              toolId: registryEntry.toolId,
              sideEffectClass: registryEntry.manifest.sideEffectClass,
              mutability: registryEntry.manifest.mutability
            }
          },
          requestedCapabilities: registryEntry.manifest.capabilities.map((item) => item.capabilityId),
          tenantId: incoming.tenantId,
          workspaceId: incoming.workspaceId,
          trace,
          ...(incoming.sessionId ? { sessionId: incoming.sessionId } : {}),
          riskFlags: [...incoming.riskFlags, ...registryEntry.manifest.tags]
        });
        if (decision.decision === "DENY") {
          const result = createToolResult({
            invocationId: `tool-invocation:denied:${Date.now()}`,
            toolId: registryEntry.toolId,
            toolVersion: registryEntry.version,
            status: "policy_denied",
            output: {},
            error: {
              code: "POLICY_DENIED",
              message: decision.reasonCodes.join(",")
            },
            provenance: {
              source: "policy-service",
              trustClassification: "CONTROL_TRUSTED"
            },
            runtime: {},
            trace
          });
          respondJson(res, 403, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            decision,
            result
          });
          return true;
        }

        const invocation = createGovernedToolInvocation({
          toolId: registryEntry.toolId,
          toolVersion: registryEntry.version,
          tenantId: incoming.tenantId,
          workspaceId: incoming.workspaceId,
          actor: principal.context.actor,
          caller: principal.context.caller,
          ...(incoming.sessionId ? { sessionId: incoming.sessionId } : {}),
          input: validatedInput,
          requestedSecretRefs: incoming.requestedSecretRefs,
          trace
        });
        const intent = buildExecutionIntentFromPolicy({
          decision,
          principalContext: principal.context,
          tenantId: incoming.tenantId,
          workspaceId: incoming.workspaceId,
          ...(incoming.sessionId ? { sessionId: incoming.sessionId } : {}),
          trace,
          action: {
            actionId: `tool.invoke.${registryEntry.toolId}`,
            actionClass: registryEntry.manifest.policyBinding.policyActionClass,
            operation: registryEntry.manifest.runtimeBinding.operation,
            toolRef: registryEntry.manifest.runtimeBinding.toolRef,
            parameters: validatedInput
          },
          target: {
            ...registryEntry.manifest.policyBinding.resource,
            tenantId: incoming.tenantId,
            workspaceId: incoming.workspaceId,
            attributes: {
              toolId: registryEntry.toolId
            }
          },
          requiredCapabilities: registryEntry.manifest.capabilities.map((item) => item.capabilityId),
          ttlSeconds: config.executionIntentTtlSeconds,
          idempotencyKey: invocation.invocationId,
          signing: { keyId: config.intentSigningKeyId, secret: config.intentSigningSecret }
        });
        executionIntents.set(intent.intentId, intent);
        if (decision.approvalRequired) {
          const requestResult = await createApprovalRequest(intent);
          const pendingIntent = executionIntentSchema.parse({
            ...intent,
            approval: {
              ...intent.approval,
              approvalRequestId: requestResult.approvalRequestId
            },
            updatedAt: new Date().toISOString()
          });
          executionIntents.set(pendingIntent.intentId, pendingIntent);
          respondJson(res, 202, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: true,
            pendingApproval: true,
            toolId: registryEntry.toolId,
            invocation,
            intent: pendingIntent,
            decision,
            approvalRequestId: requestResult.approvalRequestId
          });
          return true;
        }
        const artifactResult = await issueSystemArtifact(intent);
        const contract = buildGovernedToolExecutionContract({
          manifest: registryEntry.manifest,
          invocation,
          intent,
          artifact: artifactResult.artifact,
          trace
        });
        const execution = await executeToolContract(contract, incoming.dryRun);
        if (execution?.toolOutput) {
          try {
            validateToolOutput(registryEntry.toolId, execution.toolOutput);
          } catch (error) {
            respondJson(res, 422, {
              schemaVersion: CONTRACT_SCHEMA_VERSION,
              accepted: false,
              errorCode: "TOOL_OUTPUT_VALIDATION_FAILED",
              error: error instanceof Error ? error.message : "tool output validation failed",
              decision,
              intent,
              execution
            });
            return true;
          }
        }
        respondJson(res, 202, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          accepted: true,
          pendingApproval: false,
          toolId: registryEntry.toolId,
          invocation,
          intent,
          decision,
          artifact: artifactResult.artifact,
          execution
        });
        return true;
      }
      if (req.method === "POST" && req.url === "/agent-runtime/turn") {
        const principal = principalResolver.resolveFromHttpHeaders(req.headers, {
          requireAuthentication: true,
          allowActorOverride: true
        });
        if (!principal.ok || !principal.context) {
          respondJson(res, principal.statusCode ?? 401, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: principal.errorCode
          });
          return true;
        }
        const incoming = agentTurnRequestSchema.parse(await readJsonBody(req));
        const run = await agentRuntime.runTurn({
          tenantId: incoming.tenantId,
          workspaceId: incoming.workspaceId,
          messageText: incoming.messageText,
          principalContext: principal.context,
          trace,
          ...(incoming.sessionId ? { sessionId: incoming.sessionId } : {}),
          config: {
            maxIterations: incoming.maxIterations ?? config.agentLoopMaxIterations,
            maxConsecutiveFailures: incoming.maxConsecutiveFailures ?? config.agentLoopMaxConsecutiveFailures,
            maxSubagentDepth: incoming.maxSubagentDepth ?? config.agentLoopMaxSubagentDepth,
            maxSubagentsPerTurn: incoming.maxSubagentsPerTurn ?? config.agentLoopMaxSubagentsPerTurn,
            maxSubagentIterations: incoming.maxSubagentIterations ?? config.agentLoopMaxSubagentIterations,
            strictPlannerParsing: incoming.strictPlannerParsing ?? config.agentLoopStrictPlannerParsing
          },
          approvalSimulation: incoming.approvalSimulation ?? "pending"
        });
        logger.info("Agent runtime turn processed", {
          runId: run.runId,
          state: run.state,
          outcome: run.outcome.status,
          iterations: run.iterations,
          sessionId: run.session.sessionId,
          traceId: run.trace.traceId,
          correlationId: run.trace.correlationId
        });
        if (run.outcome.status === "awaiting_approval") {
          await persistAwaitingApprovalRun(run);
        }
        respondJson(
          res,
          run.outcome.status === "completed"
            ? 200
            : run.outcome.status === "awaiting_clarification"
              ? 202
            : run.outcome.status === "awaiting_approval"
              ? 202
              : run.outcome.status === "halted_denied"
                ? 403
                : 500,
          {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: run.outcome.status === "completed",
            run
          }
        );
        return true;
      }
      if (req.method === "POST" && req.url === "/agent-runtime/resume") {
        const principal = principalResolver.resolveFromHttpHeaders(req.headers, {
          requireAuthentication: true,
          allowActorOverride: true
        });
        if (!principal.ok || !principal.context) {
          respondJson(res, principal.statusCode ?? 401, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: principal.errorCode
          });
          return true;
        }
        const incoming = agentRunResumeRequestSchema.parse(await readJsonBody(req));
        try {
          const run = await resumeAgentRun({
            ...(incoming.runId ? { runId: incoming.runId } : {}),
            ...(incoming.approvalRequestId ? { approvalRequestId: incoming.approvalRequestId } : {}),
            decision: incoming.decision,
            ...(incoming.artifact ? { artifact: incoming.artifact } : {}),
            decidedBy: principal.context.actor,
            ...(incoming.reason ? { reason: incoming.reason } : {})
          });
          respondJson(
            res,
            run.outcome.status === "completed"
              ? 200
              : run.outcome.status === "halted_denied"
                ? 403
                : run.outcome.status === "failed"
                  ? 502
                  : 202,
            {
              schemaVersion: CONTRACT_SCHEMA_VERSION,
              accepted: run.outcome.status === "completed",
              run
            }
          );
        } catch (error) {
          respondJson(res, 409, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: error instanceof Error ? error.message.split(":")[0] : "AGENT_RUN_RESUME_FAILED",
            error: error instanceof Error ? error.message : String(error)
          });
        }
        return true;
      }
      if (req.method === "POST" && req.url === "/orchestration/plan") {
        const principal = principalResolver.resolveFromHttpHeaders(req.headers, {
          requireAuthentication: true,
          allowActorOverride: true
        });
        if (!principal.ok || !principal.context) {
          respondJson(res, principal.statusCode ?? 401, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: principal.errorCode
          });
          return true;
        }
        const incoming = planRequestSchema.parse(await readJsonBody(req));
        const decision = await queryPolicyForOrchestration(policyClient, {
          principalContext: principal.context,
          actionClass: "invoke",
          actionId: incoming.actionId,
          resource: {
            resourceClass: "agent-definition",
            resourceId: "agent:default-planner",
            tenantId: incoming.tenantId,
            workspaceId: incoming.workspaceId,
            attributes: {}
          },
          requestedCapabilities: ["agent.invoke"],
          tenantId: incoming.tenantId,
          workspaceId: incoming.workspaceId,
          trace,
          ...(incoming.sessionId ? { sessionId: incoming.sessionId } : {}),
          riskFlags: incoming.riskFlags
        });
        const memoryCandidates: MemoryContextCandidatesResponse = await memoryClient.getContextCandidates({
          schemaVersion: "1.0",
          tenantId: incoming.tenantId,
          workspaceId: incoming.workspaceId,
          actorPrincipal: principal.context.actor,
          callerPrincipal: principal.context.caller,
          ...(incoming.sessionId ? { sessionId: incoming.sessionId } : {}),
          queryText: incoming.messageText,
          maxPerClass: 2,
          trace
        }).catch(() => ({
          schemaVersion: "1.0" as const,
          records: [],
          trace
        }));
        const assembledContext = await contextAssembler.assembleForMessage({
          message: {
            messageId: `plan:${Date.now()}`,
            text: incoming.messageText,
            sender: principal.context.actor,
            trustClassification: "USER_OWNED",
            sourceRef: "orchestration.plan.request"
          },
          sessionResolve: {
            tenantId: incoming.tenantId,
            workspaceId: incoming.workspaceId,
            isolationMode: config.sessionDefaultIsolationMode,
            sessionType: "user_interaction",
            owner: principal.context.actor,
            createdBy: servicePrincipal,
            participants: [principal.context.caller],
            ...(incoming.sessionId ? { explicitSessionId: incoming.sessionId } : {}),
            resolutionHint: principal.context.actor.principalId
          },
          trace: {
            traceId: trace.traceId,
            correlationId: trace.correlationId,
            ...(trace.parentTraceId ? { parentTraceId: trace.parentTraceId } : {})
          },
          systemInstructions: [
            "Session membership does not grant privileges. Policy evaluation governs authorization."
          ],
          policyNotes: [`policy-decision:${decision.decision}`],
          additionalSources: memoryCandidates.records.map((record) =>
            memoryRecordToContextSource({
              record,
              sessionId: incoming.sessionId ?? `session:pending:plan`
            })
          ),
          tokenBudget: config.sessionContextTokenBudget
        });
        logger.info("Policy evaluated orchestration plan request", {
          decision: decision.decision,
          reasonCodes: decision.reasonCodes,
          auditRecordId: decision.auditRecordId,
          sessionId: assembledContext.session.sessionId,
          contextTraceId: assembledContext.trace.traceId
        });
        if (decision.decision === "DENY") {
          respondJson(res, 403, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            queued: false,
            decision,
            sessionId: assembledContext.session.sessionId,
            contextTraceId: assembledContext.trace.traceId
          });
          return true;
        }
        respondJson(res, 202, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          queued: true,
          decision,
          sessionId: assembledContext.session.sessionId,
          contextTraceId: assembledContext.trace.traceId,
          contextChunkCount: assembledContext.chunks.length
        });
        return true;
      }
      if (req.method === "GET" && req.url?.startsWith("/orchestration/context-traces")) {
        const url = new URL(req.url, "http://localhost");
        const sessionId = url.searchParams.get("sessionId");
        if (!sessionId) {
          respondJson(res, 400, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            error: "sessionId query parameter is required"
          });
          return true;
        }
        const traces = await sessionStore.listContextTraces({ sessionId, limit: 100 });
        respondJson(res, 200, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          traces
        });
        return true;
      }
      if (req.method === "GET" && req.url?.startsWith("/orchestration/sessions")) {
        const url = new URL(req.url, "http://localhost");
        const sessionId = url.searchParams.get("sessionId");
        if (!sessionId) {
          respondJson(res, 400, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            error: "sessionId query parameter is required"
          });
          return true;
        }
        const session = await sessionStore.getSessionById(sessionId);
        if (!session) {
          respondJson(res, 404, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            error: "session not found"
          });
          return true;
        }
        const messages = await sessionStore.listSessionMessages({ sessionId, limit: 50 });
        respondJson(res, 200, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          session,
          messages
        });
        return true;
      }
      if (req.method === "GET" && req.url?.startsWith("/orchestration/event-results")) {
        const principal = principalResolver.resolveFromHttpHeaders(req.headers, {
          requireAuthentication: true,
          allowActorOverride: false
        });
        if (!principal.ok) {
          respondJson(res, principal.statusCode ?? 401, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            errorCode: principal.errorCode
          });
          return true;
        }
        const url = new URL(req.url, "http://localhost");
        const eventId = url.searchParams.get("eventId");
        if (!eventId) {
          respondJson(res, 400, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            error: "eventId query parameter is required"
          });
          return true;
        }
        const result = harnessEventResults.get(eventId);
        if (!result) {
          respondJson(res, 404, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            status: "pending",
            eventId
          });
          return true;
        }
        respondJson(res, result.status === "completed" ? 200 : result.status === "awaiting_approval" || result.status === "awaiting_clarification" ? 202 : 502, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          result
        });
        return true;
      }
      if (req.method === "POST" && req.url === "/orchestration/execution-intents") {
        const principal = principalResolver.resolveFromHttpHeaders(req.headers, {
          requireAuthentication: true,
          allowActorOverride: true
        });
        if (!principal.ok || !principal.context) {
          respondJson(res, principal.statusCode ?? 401, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: principal.errorCode
          });
          return true;
        }
        const incoming = intentCreationSchema.parse(await readJsonBody(req));
        const decision = await queryPolicyForOrchestration(policyClient, {
          principalContext: principal.context,
          actionClass: incoming.action.actionClass,
          actionId: incoming.action.actionId,
          resource: incoming.target,
          requestedCapabilities: incoming.requiredCapabilities,
          tenantId: incoming.tenantId,
          workspaceId: incoming.workspaceId,
          trace,
          ...(incoming.sessionId ? { sessionId: incoming.sessionId } : {}),
          riskFlags: incoming.riskFlags,
          ...(incoming.riskDeclaredLevel ? { riskDeclaredLevel: incoming.riskDeclaredLevel } : {})
        });

        const baseIntent = buildExecutionIntentFromPolicy({
          decision,
          principalContext: principal.context,
          tenantId: incoming.tenantId,
          workspaceId: incoming.workspaceId,
          ...(incoming.sessionId ? { sessionId: incoming.sessionId } : {}),
          trace,
          action: {
            actionId: incoming.action.actionId,
            actionClass: incoming.action.actionClass,
            operation: incoming.action.operation,
            parameters: incoming.action.parameters,
            ...(incoming.action.toolRef ? { toolRef: incoming.action.toolRef } : {})
          },
          target: incoming.target,
          requiredCapabilities: incoming.requiredCapabilities,
          ttlSeconds: config.executionIntentTtlSeconds,
          ...(incoming.idempotencyKey ? { idempotencyKey: incoming.idempotencyKey } : {}),
          signing: { keyId: config.intentSigningKeyId, secret: config.intentSigningSecret }
        });
        let intent = baseIntent;
        executionIntents.set(intent.intentId, intent);

        if (decision.decision === "DENY") {
          respondJson(res, 403, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            intent,
            decision
          });
          return true;
        }

        if (decision.approvalRequired) {
          const requestResult = await createApprovalRequest(intent);
          intent = executionIntentSchema.parse({
            ...intent,
            approval: {
              ...intent.approval,
              approvalRequestId: requestResult.approvalRequestId
            },
            updatedAt: new Date().toISOString()
          });
          executionIntents.set(intent.intentId, intent);
          respondJson(res, 202, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: true,
            intent,
            decision,
            approvalRequestId: requestResult.approvalRequestId
          });
          return true;
        }

        const artifactResult = await issueSystemArtifact(intent);
        respondJson(res, 201, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          accepted: true,
          intent,
          decision,
          artifact: artifactResult.artifact,
          approvalRecord: artifactResult.approvalRecord
        });
        return true;
      }
      if (req.method === "POST" && req.url === "/orchestration/execution-intents/approval-decision") {
        const principal = principalResolver.resolveFromHttpHeaders(req.headers, {
          requireAuthentication: true,
          allowActorOverride: true
        });
        if (!principal.ok || !principal.context) {
          respondJson(res, principal.statusCode ?? 401, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: principal.errorCode
          });
          return true;
        }
        const incoming = approvalDecisionSchema.parse(await readJsonBody(req));
        const intent = executionIntents.get(incoming.intentId);
        if (!intent) {
          respondJson(res, 404, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            error: "intent not found"
          });
          return true;
        }
        const response = await fetch(`${config.approvalServiceBaseUrl}/approvals/requests/decision`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${issueServiceToken(["approval.request.decide", "service:orchestrator"])}`
          },
          body: JSON.stringify({
            approvalRequestId: incoming.approvalRequestId,
            intent,
            decision: {
              decision: incoming.decision,
              decidedBy: principal.context.actor,
              decidedAt: new Date().toISOString(),
              ...(incoming.reason ? { reason: incoming.reason } : {}),
              trace
            }
          })
        });
        const body = await response.json();
        if (!response.ok) {
          respondJson(res, response.status, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            error: body
          });
          return true;
        }
        const updatedIntent = executionIntentSchema.parse({
          ...intent,
          approval: {
            ...intent.approval,
            state: incoming.decision === "approved" ? "approved" : "rejected",
            ...(incoming.decision === "approved" ? { approvedBy: principal.context.actor } : {}),
            ...(incoming.decision === "approved" ? { approvedAt: new Date().toISOString() } : {})
          },
          lifecycle: incoming.decision === "approved" ? "execution_authorized" : "rejected",
          updatedAt: new Date().toISOString()
        });
        executionIntents.set(updatedIntent.intentId, updatedIntent);
        respondJson(res, 200, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          intent: updatedIntent,
          approval: body
        });
        return true;
      }
      if (req.method === "GET" && req.url?.startsWith("/orchestration/execution-intents")) {
        const url = new URL(req.url, "http://localhost");
        const intentId = url.searchParams.get("intentId");
        if (!intentId) {
          respondJson(res, 400, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            error: "intentId query parameter is required"
          });
          return true;
        }
        const intent = executionIntents.get(intentId);
        if (!intent) {
          respondJson(res, 404, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            error: "intent not found"
          });
          return true;
        }
        const artifactResponse = await fetch(
          `${config.approvalServiceBaseUrl}/approvals/artifacts?intentId=${encodeURIComponent(intentId)}`,
          {
            method: "GET",
            headers: {
              authorization: `Bearer ${issueServiceToken(["approval.artifact.read", "service:orchestrator"])}`
            }
          }
        );
        const artifactBody = artifactResponse.ok ? await artifactResponse.json() : undefined;
        respondJson(res, 200, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          intent,
          ...(artifactBody?.artifact ? { artifact: artifactBody.artifact } : {})
        });
        return true;
      }
      if (req.method === "POST" && req.url === "/internal/events") {
        const principal = principalResolver.resolveFromHttpHeaders(req.headers, {
          requireAuthentication: true,
          allowActorOverride: false
        });
        if (!principal.ok) {
          respondJson(res, principal.statusCode ?? 401, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            errorCode: principal.errorCode
          });
          return true;
        }
        const event = await readJsonBody(req);
        const outcome = await consumer.consumeRaw(event);
        if (outcome === "dead-lettered") {
          respondJson(res, 422, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            accepted: false,
            outcome,
            deadLetterCount: deadLetterStore.records.length
          });
          return true;
        }
        respondJson(res, 202, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          accepted: true,
          outcome,
          callerPrincipalId: principal.context?.caller.principalId
        });
        return true;
      }
      if (req.method === "GET" && req.url === "/internal/dead-letter") {
        respondJson(res, 200, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          deadLetters: deadLetterStore.records
        });
        return true;
      }
      return false;
    }
  });
}

void main().catch((error) => {
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      service: "orchestrator-service",
      message: "Service bootstrap failed",
      error: error instanceof Error ? error.message : "unknown"
    })
  );
  process.exit(1);
});
