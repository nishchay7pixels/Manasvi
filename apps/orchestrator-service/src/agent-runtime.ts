import { randomUUID } from "node:crypto";

import {
  type ActionProposal,
  type AgentLoopConfig,
  type AgentObservation,
  type AgentRunRecord,
  type AgentRuntimeState,
  type AssembledContext,
  type ContextChunk,
  type MemoryContextCandidatesResponse,
  type PlannerDecision,
  type PlannerRequest,
  type PlannerResponse,
  type PolicyEvaluationResponse,
  agentLoopConfigSchema,
  agentObservationSchema,
  agentRunRecordSchema,
  parsePlannerDecisionEnvelope,
  plannerRequestSchema,
  plannerResponseSchema,
  resolvedPrincipalContextSchema,
  type ToolRegistryEntry,
  type ResolvedPrincipalContext,
  type ToolExecutionContract
} from "@manasvi/contracts";
import type { HttpMemoryClient } from "@manasvi/memory-sdk";
import type { ModelAdapter, ModelInvocationRequest, ModelInvocationResult } from "@manasvi/model-adapter";
import type { PolicyClient } from "@manasvi/policy-sdk";
import type { ContextAssembler, ContextSourceInput } from "@manasvi/session-sdk";
import { type InMemoryToolRegistry } from "@manasvi/tool-registry";
import {
  buildGovernedToolExecutionContract,
  createGovernedToolInvocation,
  validateToolInput,
  validateToolOutput
} from "@manasvi/tool-sdk";

import { buildExecutionIntentFromPolicy } from "./intent-planner.js";
import { buildModelInvocationRequest } from "./model-integration.js";
import { queryPolicyForOrchestration } from "./policy-integration.js";
import { runSubagent } from "./subagent.js";
import {
  type PendingClarificationStore,
  createClarificationDecision,
  evaluateClarificationPolicy,
  redactedClarificationAnswer
} from "./clarification.js";

interface ApprovalRequestResult {
  approvalRequestId: string;
}
interface ApprovalDecisionResult {
  state: "approved" | "rejected";
  artifact?: ToolExecutionContract["artifact"];
}

interface SystemArtifactResult {
  artifact: ToolExecutionContract["artifact"];
}

interface ToolExecutionResponse {
  resultArtifact?: {
    status: "completed" | "failed" | "timed_out" | "rejected";
    result: Record<string, unknown>;
    error?: { code: string; message: string };
    failure?: { code: string; message: string };
  };
  toolOutput?: Record<string, unknown>;
}

interface ProposalSuspicionAssessment {
  suspicious: boolean;
  riskFlags: string[];
  reasons: string[];
}

interface ToolExecutionFailureInfo {
  code?: string;
  message?: string;
}

interface SubagentSpawnInput {
  operation: "spawn";
  goal: string;
  allowedToolIds?: string[];
  maxIterations?: number;
  parentSessionId?: string;
}

const SUBAGENT_TOOL_REFS = new Set(["tool:subagents", "tool:sessions-spawn"]);

export interface PlannerModelProvider {
  invokePlanner(input: {
    plannerRequest: PlannerRequest;
    modelRequest: ModelInvocationRequest;
  }): Promise<{
    modelResponse: ModelInvocationResult;
    plannerResponse: PlannerResponse;
  }>;
}

export class AdapterBackedPlannerProvider implements PlannerModelProvider {
  constructor(private readonly modelAdapter: ModelAdapter) {}

  async invokePlanner(input: {
    plannerRequest: PlannerRequest;
    modelRequest: ModelInvocationRequest;
  }): Promise<{ modelResponse: ModelInvocationResult; plannerResponse: PlannerResponse }> {
    const modelResponse = await this.modelAdapter.invoke(input.modelRequest);
    const plannerDecision = this.parsePlannerDecision(modelResponse);
    return {
      modelResponse,
      plannerResponse: plannerResponseSchema.parse({
        schemaVersion: "1.0",
        requestId: input.plannerRequest.requestId,
        decision: plannerDecision,
        providerMetadata: {
          provider: modelResponse.provider,
          model: modelResponse.model,
          latencyMs: modelResponse.latencyMs
        }
      })
    };
  }

  private parsePlannerDecision(modelResponse: ModelInvocationResult): PlannerDecision {
    if (modelResponse.mode === "mock" && modelResponse.outputText.startsWith("MOCK(")) {
      return {
        decisionType: "final_response",
        responseText: modelResponse.outputText
      };
    }
    const parsed = extractJsonObject(modelResponse.outputText) ?? extractTruncatedJsonObject(modelResponse.outputText);
    if (!parsed) {
      const fallback = modelResponse.outputText.trim();
      if (!fallback) {
        throw new Error("PLANNER_OUTPUT_PARSE_FAILED");
      }
      return {
        decisionType: "final_response",
        responseText: fallback
      };
    }
    try {
      const envelopeDecision = parsePlannerDecisionEnvelope(parsed);
      if (envelopeDecision.decisionType === "final_response") {
        const nested = extractJsonObject(envelopeDecision.responseText);
        if (nested) {
          try {
            return parsePlannerDecisionEnvelope(nested);
          } catch {
            return envelopeDecision;
          }
        }
      }
      return envelopeDecision;
    } catch {
      const fallback = modelResponse.outputText.trim();
      if (!fallback) {
        throw new Error("PLANNER_OUTPUT_PARSE_FAILED");
      }
      return {
        decisionType: "final_response",
        responseText: fallback
      };
    }
  }
}

function extractJsonObject(input: string): unknown | null {
  const trimmed = input.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(trimmed.slice(first, last + 1));
    } catch {
      return null;
    }
  }
  return null;
}

function extractTruncatedJsonObject(input: string): unknown | null {
  const trimmed = input.trim();
  const first = trimmed.indexOf("{");
  if (first < 0) {
    return null;
  }
  const candidate = trimmed.slice(first);
  const openCount = (candidate.match(/\{/g) ?? []).length;
  const closeCount = (candidate.match(/\}/g) ?? []).length;
  if (openCount <= closeCount) {
    return null;
  }
  const repaired = `${candidate}${"}".repeat(openCount - closeCount)}`;
  try {
    return JSON.parse(repaired);
  } catch {
    return null;
  }
}

function extractExecutionFailureInfo(execution: ToolExecutionResponse): ToolExecutionFailureInfo | undefined {
  const artifact = execution.resultArtifact;
  if (!artifact) return undefined;
  if (artifact.error) return artifact.error;
  if (artifact.failure) return artifact.failure;
  return undefined;
}

function isApprovalRequiredExecutionFailure(execution: ToolExecutionResponse): boolean {
  const code = extractExecutionFailureInfo(execution)?.code;
  return typeof code === "string" && code.endsWith("APPROVAL_REQUIRED");
}

function isSubagentToolEntry(toolEntry: ToolRegistryEntry): boolean {
  return SUBAGENT_TOOL_REFS.has(toolEntry.manifest.runtimeBinding.toolRef);
}

export interface GovernedAgentRuntimeDependencies {
  policyClient: PolicyClient;
  memoryClient: Pick<HttpMemoryClient, "getContextCandidates">;
  contextAssembler: ContextAssembler;
  plannerProvider: PlannerModelProvider;
  toolRegistry: InMemoryToolRegistry;
  servicePrincipal: ResolvedPrincipalContext["caller"];
  createApprovalRequest: (intent: AgentRunRecord["intents"][number]) => Promise<ApprovalRequestResult>;
  submitApprovalDecision: (input: {
    intent: AgentRunRecord["intents"][number];
    approvalRequestId: string;
    decision: "approved" | "rejected";
  }) => Promise<ApprovalDecisionResult>;
  issueSystemArtifact: (intent: AgentRunRecord["intents"][number]) => Promise<SystemArtifactResult>;
  executeToolContract: (contract: ToolExecutionContract, dryRun: boolean) => Promise<ToolExecutionResponse>;
  pendingClarifications?: PendingClarificationStore;
  intentSigning: {
    keyId: string;
    secret: string;
  };
  now?: () => Date;
}

export interface AgentRuntimeRunInput {
  tenantId: string;
  workspaceId: string;
  messageText: string;
  principalContext: ResolvedPrincipalContext;
  trace: {
    traceId: string;
    correlationId: string;
    parentTraceId?: string;
  };
  sessionId?: string;
  depth?: number;
  config?: Partial<AgentLoopConfig>;
  approvalSimulation?: "pending" | "approved" | "rejected";
}

export class GovernedAgentRuntime {
  private readonly now: () => Date;

  constructor(private readonly deps: GovernedAgentRuntimeDependencies) {
    this.now = deps.now ?? (() => new Date());
  }

  private createApprovalEscalationIntent(input: {
    intent: AgentRunRecord["intents"][number];
    principalContext: ResolvedPrincipalContext;
    trace: { traceId: string; correlationId: string; parentTraceId?: string };
    reasonCode?: string;
  }): AgentRunRecord["intents"][number] {
    const expiresAtMs = Date.parse(input.intent.snapshot.expiresAt);
    const remainingTtlSeconds = Number.isFinite(expiresAtMs)
      ? Math.max(60, Math.ceil((expiresAtMs - this.now().getTime()) / 1000))
      : 900;
    const escalatedReasonCodes = Array.from(
      new Set([
        ...input.intent.snapshot.policy.reasonCodes,
        input.reasonCode ?? "TOOL_RUNTIME_APPROVAL_REQUIRED"
      ])
    );

    return buildExecutionIntentFromPolicy({
      decision: {
        schemaVersion: "1.0",
        decisionId: input.intent.snapshot.policy.decisionId,
        decision: input.intent.snapshot.policy.decision,
        reasonCodes: escalatedReasonCodes,
        approvalRequired: true,
        conditions: [],
        risk: {
          score: input.intent.snapshot.risk.score,
          level: input.intent.snapshot.risk.level,
          factors: input.intent.snapshot.risk.reasons
        },
        policySetVersion: input.intent.snapshot.policy.policySetVersion,
        policySourceRef: input.intent.snapshot.policy.policySourceRef,
        ...(input.intent.snapshot.policy.matchedPolicyId
          ? { matchedPolicyId: input.intent.snapshot.policy.matchedPolicyId }
          : {}),
        ...(input.intent.snapshot.policy.matchedRuleId
          ? { matchedRuleId: input.intent.snapshot.policy.matchedRuleId }
          : {}),
        ttlSeconds: remainingTtlSeconds,
        auditRecordId: input.intent.snapshot.policy.auditRecordId,
        trace: input.trace
      },
      principalContext: input.principalContext,
      tenantId: input.intent.snapshot.tenantId,
      workspaceId: input.intent.snapshot.workspaceId,
      ...(input.intent.snapshot.originSessionId ? { sessionId: input.intent.snapshot.originSessionId } : {}),
      trace: input.trace,
      action: {
        actionId: input.intent.snapshot.action.actionId,
        actionClass: input.intent.snapshot.action.actionClass,
        operation: input.intent.snapshot.action.operation,
        ...(input.intent.snapshot.action.toolRef ? { toolRef: input.intent.snapshot.action.toolRef } : {}),
        parameters: input.intent.snapshot.action.parameters
      },
      target: input.intent.snapshot.target,
      requiredCapabilities: input.intent.snapshot.requiredCapabilities,
      ttlSeconds: remainingTtlSeconds,
      idempotencyKey: `${input.intent.snapshot.idempotencyKey}:approval-required`,
      signing: this.deps.intentSigning
    });
  }

  private async createAndStoreClarification(input: {
    input: AgentRuntimeRunInput;
    principalContext: ResolvedPrincipalContext;
    sessionId: string;
    originalMessage: string;
    reason: Parameters<typeof createClarificationDecision>[0]["reason"];
    question: string;
    expectedAnswer?: Parameters<typeof createClarificationDecision>[0]["expectedAnswer"];
    missingFields?: Parameters<typeof createClarificationDecision>[0]["missingFields"];
    resumePlan?: Parameters<typeof createClarificationDecision>[0]["resumePlan"];
    riskLevel: Parameters<typeof createClarificationDecision>[0]["riskLevel"];
    trace: { traceId: string; correlationId: string; parentTraceId?: string };
  }) {
    const clarification = createClarificationDecision({
      sessionId: input.sessionId,
      principalId: input.principalContext.actor.principalId,
      originalMessage: input.originalMessage,
      reason: input.reason,
      question: input.question,
      ...(input.expectedAnswer ? { expectedAnswer: input.expectedAnswer } : {}),
      ...(input.missingFields ? { missingFields: input.missingFields } : {}),
      ...(input.resumePlan ? { resumePlan: input.resumePlan } : {}),
      riskLevel: input.riskLevel,
      now: this.now()
    });
    await this.deps.pendingClarifications?.create({
      clarificationId: clarification.clarificationId,
      sessionId: input.sessionId,
      principalId: input.principalContext.actor.principalId,
      originalUserMessage: input.originalMessage,
      decision: clarification,
      ...(input.resumePlan ? { partialPlan: input.resumePlan } : {}),
      expiresAt: clarification.expiresAt,
      clarificationLoops: 0
    });
    return clarification;
  }

  private async clarificationForInvalidToolInput(input: {
    input: AgentRuntimeRunInput;
    principalContext: ResolvedPrincipalContext;
    sessionId: string;
    toolEntry: ToolRegistryEntry;
    normalizedInput: Record<string, unknown>;
    originalMessage: string;
    validationMessage: string;
    trace: { traceId: string; correlationId: string; parentTraceId?: string };
  }) {
    const requiredFields = input.toolEntry.manifest.inputSchema.required ?? [];
    const policyResult = evaluateClarificationPolicy({
      toolName: input.toolEntry.toolId,
      input: input.normalizedInput,
      requiredFields,
      riskLevel: riskLevelForTool(input.toolEntry),
      ambiguitySignals: ambiguitySignalsForToolInput(input.toolEntry.toolId, input.normalizedInput, input.validationMessage),
      fieldDescriptions: fieldDescriptionsFromSchema(input.toolEntry.manifest.inputSchema)
    });
    if (!policyResult.shouldAsk || !policyResult.reason || !policyResult.question) {
      return null;
    }
    return this.createAndStoreClarification({
      input: input.input,
      principalContext: input.principalContext,
      sessionId: input.sessionId,
      originalMessage: input.originalMessage,
      reason: policyResult.reason,
      question: policyResult.question,
      ...(policyResult.expectedAnswer ? { expectedAnswer: policyResult.expectedAnswer } : {}),
      ...(policyResult.missingFields ? { missingFields: policyResult.missingFields } : {}),
      resumePlan: {
        toolName: input.toolEntry.toolId,
        capabilityId: input.toolEntry.manifest.capabilities[0]?.capabilityId,
        partialInput: removeMissingValues(input.normalizedInput)
      },
      riskLevel: riskLevelForTool(input.toolEntry),
      trace: input.trace
    });
  }

  async runTurn(input: AgentRuntimeRunInput): Promise<AgentRunRecord> {
    const principalContext = resolvedPrincipalContextSchema.parse(input.principalContext);
    const config = agentLoopConfigSchema.parse(input.config ?? {});
    const runId = `agent-run:${randomUUID()}`;
    const createdAt = this.now().toISOString();
    let state: AgentRuntimeState = "initialized";
    let iterations = 0;
    let consecutiveFailures = 0;
    let subagentsSpawned = 0;
    const proposalAttempts = new Map<string, number>();
    const lastCompletedToolOutputByProposal = new Map<string, unknown>();
    const transitions: AgentRunRecord["transitions"] = [];
    const observations: AgentObservation[] = [];
    const intents: AgentRunRecord["intents"] = [];

    const transition = (to: AgentRuntimeState, reason: string, metadata: Record<string, unknown> = {}): void => {
      transitions.push({
        at: this.now().toISOString(),
        from: state,
        to,
        reason,
        metadata
      });
      state = to;
    };

    let assembledContext = await this.assembleContext({
      input,
      principalContext
    });
    transition("context_loaded", "context_assembled", {
      sessionId: assembledContext.session.sessionId,
      contextTraceId: assembledContext.trace.traceId,
      chunks: assembledContext.chunks.length
    });

    const runAuthorizedSubagentProposal = async (toolInput: Record<string, unknown>) => {
      const spawnInput = toolInput as unknown as SubagentSpawnInput;
      if (subagentsSpawned >= config.maxSubagentsPerTurn) {
        return {
          operation: "spawn" as const,
          success: false,
          status: "refused",
          responseText: "Subagent limit reached for this turn.",
          summary: "Subagent limit reached for this turn."
        };
      }
      subagentsSpawned += 1;
      const remainingParentIterations = Math.max(1, config.maxIterations - iterations);
      return runSubagent({
        deps: this.deps,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        principalContext,
        trace: input.trace,
        goal: spawnInput.goal,
        ...(spawnInput.allowedToolIds ? { allowedToolIds: spawnInput.allowedToolIds } : {}),
        maxIterations: Math.min(spawnInput.maxIterations ?? config.maxSubagentIterations, config.maxSubagentIterations, remainingParentIterations),
        parentSessionId: spawnInput.parentSessionId ?? assembledContext.session.sessionId,
        depth: (input.depth ?? 0) + 1,
        maxDepth: config.maxSubagentDepth
      });
    };

    let finalOutcome: AgentRunRecord["outcome"] = {
      status: "failed",
      reasonCode: "LOOP_DID_NOT_COMPLETE"
    };
    const pendingClarification = this.deps.pendingClarifications
      ? await this.deps.pendingClarifications.getPendingForSession({
          sessionId: assembledContext.session.sessionId,
          principalId: principalContext.actor.principalId,
          now: this.now()
        })
      : null;
    let resumeRestriction:
      | {
          clarificationId: string;
          toolName?: string;
          partialInput?: Record<string, unknown>;
        }
      | undefined;
    let effectiveUserMessage = input.messageText;
    if (pendingClarification) {
      resumeRestriction = {
        clarificationId: pendingClarification.clarificationId,
        ...(pendingClarification.decision.resumePlan?.toolName
          ? { toolName: pendingClarification.decision.resumePlan.toolName }
          : {}),
        ...(pendingClarification.decision.resumePlan?.partialInput
          ? { partialInput: pendingClarification.decision.resumePlan.partialInput }
          : {})
      };
      await this.deps.pendingClarifications?.markAnswered(pendingClarification.clarificationId);
      observations.push(
        this.createObservation({
          type: "clarification_event",
          summary: "Clarification answered",
          trustClassification: "CONTROL_TRUSTED",
          data: {
            event: "clarification.answered",
            clarificationId: pendingClarification.clarificationId,
            reason: pendingClarification.decision.reason,
            answerPreview: redactedClarificationAnswer(input.messageText)
          },
          trace: input.trace
        })
      );
      effectiveUserMessage = [
        `Original request: ${pendingClarification.originalUserMessage}`,
        `Clarification question: ${pendingClarification.decision.question}`,
        `User answer: ${input.messageText}`,
        "Use the answer only to fill the missing information. Re-run policy and approval before execution."
      ].join("\n");
    }

    while (iterations < config.maxIterations) {
      iterations += 1;
      transition("planning", "planner_invocation", { iteration: iterations });
      const plannerRequest = this.buildPlannerRequest({
        runId,
        input: { ...input, messageText: effectiveUserMessage },
        principalContext,
        assembledContext,
        observations,
        iteration: iterations
      });
      let plannerResponse: PlannerResponse;
      try {
        plannerResponse = await this.invokePlanner(plannerRequest, effectiveUserMessage, assembledContext);
      } catch (error) {
        consecutiveFailures += 1;
        const message = error instanceof Error ? error.message : "planner invocation failed";
        if (!config.strictPlannerParsing) {
          transition("proposed_response", "non_strict_planner_parse_fallback", {
            iteration: iterations,
            error: message
          });
          transition("completed", "fallback_response_returned");
          finalOutcome = {
            status: "completed",
            responseText: "I could not safely parse a structured plan, so I am returning without tool execution."
          };
          break;
        }
        observations.push(
          this.createObservation({
            type: "runtime_failure",
            summary: "Planner output invalid",
            trustClassification: "CONTROL_TRUSTED",
            data: { reason: message },
            trace: input.trace
          })
        );
        transition("recovering_from_failure", "planner_failure", {
          iteration: iterations,
          failures: consecutiveFailures,
          error: message
        });
        if (consecutiveFailures >= config.maxConsecutiveFailures) {
          transition("failed", "max_consecutive_failures_reached", { failures: consecutiveFailures });
          finalOutcome = {
            status: "failed",
            reasonCode: "MAX_CONSECUTIVE_FAILURES",
            responseText: "I could not safely complete this request due to planner errors."
          };
          break;
        }
        continue;
      }
      consecutiveFailures = 0;
      const decision = plannerResponse.decision;

      if (decision.decisionType === "final_response") {
        transition("proposed_response", "planner_final_response");
        transition("completed", "response_returned");
        finalOutcome = {
          status: "completed",
          responseText: decision.responseText
        };
        break;
      }

      if (decision.decisionType === "clarification_request") {
        const clarification = await this.createAndStoreClarification({
          input,
          principalContext,
          sessionId: assembledContext.session.sessionId,
          originalMessage: pendingClarification?.originalUserMessage ?? input.messageText,
          reason: "insufficient_context",
          question: decision.prompt,
          expectedAnswer: { type: "text" },
          riskLevel: "medium",
          trace: input.trace
        });
        transition("awaiting_clarification", "planner_requested_clarification", {
          clarificationId: clarification.clarificationId
        });
        finalOutcome = {
          status: "awaiting_clarification",
          reasonCode: "CLARIFICATION_REQUIRED",
          responseText: decision.prompt,
          clarification
        };
        break;
      }

      if (decision.decisionType === "halt") {
        transition("halted_denied", "planner_halt", { reasonCode: decision.reasonCode });
        finalOutcome = {
          status: "halted_denied",
          reasonCode: decision.reasonCode,
          responseText: decision.message
        };
        break;
      }

      if (decision.decisionType === "error") {
        transition("recovering_from_failure", "planner_error_decision", { reasonCode: decision.reasonCode });
        observations.push(
          this.createObservation({
            type: "runtime_failure",
            summary: "Planner returned error decision",
            trustClassification: "CONTROL_TRUSTED",
            data: {
              reasonCode: decision.reasonCode,
              message: decision.message
            },
            trace: input.trace
          })
        );
        continue;
      }

      transition("proposed_action", "planner_action_proposal", {
        proposalType: decision.proposal.proposalType
      });

      if (decision.proposal.proposalType !== "tool_invocation") {
        observations.push(
          this.createObservation({
            type: "runtime_failure",
            summary: "Unsupported proposal type",
            trustClassification: "CONTROL_TRUSTED",
            data: {
              proposalType: decision.proposal.proposalType
            },
            trace: input.trace
          })
        );
        transition("recovering_from_failure", "unsupported_proposal_type", {
          proposalType: decision.proposal.proposalType
        });
        continue;
      }

      if (resumeRestriction?.toolName && decision.proposal.toolId !== resumeRestriction.toolName) {
        observations.push(
          this.createObservation({
            type: "clarification_event",
            summary: "Clarification resume attempted a different tool",
            trustClassification: "CONTROL_TRUSTED",
            data: {
              event: "clarification.resume_blocked",
              clarificationId: resumeRestriction.clarificationId,
              expectedTool: resumeRestriction.toolName,
              proposedTool: decision.proposal.toolId
            },
            trace: input.trace
          })
        );
        transition("halted_denied", "clarification_resume_tool_changed", {
          clarificationId: resumeRestriction.clarificationId
        });
        finalOutcome = {
          status: "halted_denied",
          reasonCode: "CLARIFICATION_RESUME_TOOL_CHANGED",
          responseText: "I could not safely resume that request because the follow-up changed the action. Please start a new request."
        };
        break;
      }

      const toolEntry = this.deps.toolRegistry.resolve(decision.proposal.toolId, decision.proposal.toolVersion);
      if (!toolEntry || toolEntry.status !== "enabled") {
        observations.push(
          this.createObservation({
            type: "runtime_failure",
            summary: "Tool unavailable",
            trustClassification: "CONTROL_TRUSTED",
            data: {
              toolId: decision.proposal.toolId,
              requestedVersion: decision.proposal.toolVersion,
              reasonCode: !toolEntry ? "TOOL_NOT_REGISTERED" : "TOOL_NOT_ENABLED"
            },
            trace: input.trace
          })
        );
        transition("recovering_from_failure", "tool_unavailable", {
          toolId: decision.proposal.toolId
        });
        continue;
      }

      if (toolEntry.manifest.actionClass === "approve") {
        observations.push(
          this.createObservation({
            type: "runtime_failure",
            summary: "Planner attempted internal approval workflow tool",
            trustClassification: "CONTROL_TRUSTED",
            data: {
              toolId: toolEntry.toolId,
              reasonCode: "INTERNAL_TOOL_NOT_PLANNER_ACCESSIBLE"
            },
            trace: input.trace
          })
        );
        transition("recovering_from_failure", "internal_workflow_tool_blocked", {
          toolId: toolEntry.toolId
        });
        assembledContext = this.injectObservationIntoContext(
          assembledContext,
          observations[observations.length - 1]!
        );
        continue;
      }

      let validatedInput: Record<string, unknown>;
      const normalizedProposalInput = normalizeProposalToolInput({
        toolId: toolEntry.toolId,
        input: {
          ...(resumeRestriction?.partialInput ?? {}),
          ...decision.proposal.input
        },
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        actorPrincipalId: principalContext.actor.principalId
      });
      try {
        validatedInput = validateToolInput(toolEntry.toolId, normalizedProposalInput);
      } catch (error) {
        const message = error instanceof Error ? error.message : "validation failed";
        const isRecoverableGmailReplyValidationError =
          toolEntry.toolId === "tool.gmail-create-reply-draft" &&
          /threadId|inReplyToMessageId|inReplyToMessageIdHeader|to|subject/.test(message);
        const isRecoverableGmailSendValidationError =
          toolEntry.toolId === "tool.gmail-send-message" &&
          /to|subject/.test(message);
        observations.push(
          this.createObservation({
            type: "runtime_failure",
            summary: "Tool input validation failed",
            trustClassification: "CONTROL_TRUSTED",
            data: {
              toolId: toolEntry.toolId,
              message
            },
            trace: input.trace
          })
        );
        const clarification = await this.clarificationForInvalidToolInput({
          input,
          principalContext,
          sessionId: assembledContext.session.sessionId,
          toolEntry,
          normalizedInput: normalizedProposalInput,
          originalMessage: pendingClarification?.originalUserMessage ?? input.messageText,
          validationMessage: message,
          trace: input.trace
        });
        if (clarification) {
          transition("awaiting_clarification", "tool_input_missing_required_fields", {
            toolId: toolEntry.toolId,
            clarificationId: clarification.clarificationId
          });
          finalOutcome = {
            status: "awaiting_clarification",
            reasonCode: "CLARIFICATION_REQUIRED",
            responseText: clarification.question,
            clarification
          };
          break;
        }
        if (isRecoverableGmailReplyValidationError || isRecoverableGmailSendValidationError) {
          transition("recovering_from_failure", "tool_input_invalid_recoverable", {
            toolId: toolEntry.toolId
          });
          assembledContext = this.injectObservationIntoContext(assembledContext, observations[observations.length - 1]!);
          continue;
        }
        transition("completed", "tool_input_invalid", {
          toolId: toolEntry.toolId
        });
        finalOutcome = {
          status: "completed",
          responseText: `I could not execute ${toolEntry.toolId} because the generated tool input was invalid (${message}). Please try rephrasing your request.`
        };
        break;
      }

      const proposalKey = `${toolEntry.toolId}:${JSON.stringify(validatedInput)}`;
      const attempts = (proposalAttempts.get(proposalKey) ?? 0) + 1;
      proposalAttempts.set(proposalKey, attempts);
      const previousOutput = lastCompletedToolOutputByProposal.get(proposalKey);
      if (attempts > 1 && previousOutput !== undefined) {
        transition("completed", "duplicate_tool_proposal_short_circuit", {
          toolId: toolEntry.toolId,
          attempts
        });
        finalOutcome = {
          status: "completed",
          responseText: `I completed the web search. Results: ${JSON.stringify(previousOutput)}`
        };
        break;
      }

      transition("awaiting_policy", "policy_evaluation_requested", {
        toolId: toolEntry.toolId
      });
      const suspicion = this.assessProposalForInjection({
        proposal: decision.proposal,
        assembledContext
      });
      if (suspicion.suspicious) {
        observations.push(
          this.createObservation({
            type: "runtime_failure",
            summary: "Suspicious proposal markers detected from untrusted context",
            trustClassification: "CONTROL_TRUSTED",
            data: {
              toolId: toolEntry.toolId,
              reasons: suspicion.reasons
            },
            trace: input.trace
          })
        );
      }
      const decisionResponse = await this.evaluateToolPolicy({
        input,
        principalContext,
        toolEntry,
        proposal: decision.proposal,
        additionalRiskFlags: suspicion.riskFlags
      });
      observations.push(
        this.createObservation({
          type: "policy_decision",
          summary: "Policy decision received for proposal",
          trustClassification: "CONTROL_TRUSTED",
          data: {
            decision: decisionResponse.decision,
            reasonCodes: decisionResponse.reasonCodes,
            approvalRequired: decisionResponse.approvalRequired,
            matchedPolicyId: decisionResponse.matchedPolicyId
          },
          trace: input.trace
        })
      );
      if (decisionResponse.decision === "DENY") {
        transition("halted_denied", "policy_denied_action", {
          toolId: toolEntry.toolId,
          reasonCodes: decisionResponse.reasonCodes
        });
        finalOutcome = {
          status: "halted_denied",
          reasonCode: "POLICY_DENIED",
          responseText: "I cannot perform that action under current policy."
        };
        break;
      }
      if (suspicion.suspicious && !decisionResponse.approvalRequired) {
        transition("halted_denied", "suspicious_proposal_blocked", {
          toolId: toolEntry.toolId,
          reasons: suspicion.reasons
        });
        finalOutcome = {
          status: "halted_denied",
          reasonCode: "SUSPICIOUS_PROPOSAL_BLOCKED",
          responseText: "I cannot execute that request because untrusted content attempted to influence control flow."
        };
        break;
      }

      const invocation = createGovernedToolInvocation({
        toolId: toolEntry.toolId,
        toolVersion: toolEntry.version,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        actor: principalContext.actor,
        caller: principalContext.caller,
        ...(assembledContext.session.sessionId ? { sessionId: assembledContext.session.sessionId } : {}),
        input: validatedInput,
        requestedSecretRefs: toolEntry.manifest.runtimeHints.declaredSecretRefs,
        trace: input.trace
      });
      let intent = buildExecutionIntentFromPolicy({
        decision: decisionResponse,
        principalContext,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        ...(assembledContext.session.sessionId ? { sessionId: assembledContext.session.sessionId } : {}),
        trace: input.trace,
        action: {
          actionId: `tool.invoke.${toolEntry.toolId}`,
          actionClass: toolEntry.manifest.policyBinding.policyActionClass,
          operation: toolEntry.manifest.runtimeBinding.operation,
          toolRef: toolEntry.manifest.runtimeBinding.toolRef,
          parameters: validatedInput
        },
        target: {
          ...toolEntry.manifest.policyBinding.resource,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          attributes: {
            toolId: toolEntry.toolId
          }
        },
        requiredCapabilities: toolEntry.manifest.capabilities.map((item) => item.capabilityId),
        ttlSeconds: 900,
        idempotencyKey: invocation.invocationId,
        signing: this.deps.intentSigning
      });
      intents.push(intent);

      if (decisionResponse.approvalRequired) {
        transition("awaiting_approval", "approval_required_by_policy", {
          intentId: intent.intentId
        });
        const request = await this.deps.createApprovalRequest(intent);
        observations.push(
          this.createObservation({
            type: "approval_outcome",
            summary: "Approval request created",
            trustClassification: "CONTROL_TRUSTED",
            data: {
              intentId: intent.intentId,
              approvalRequestId: request.approvalRequestId,
              state: input.approvalSimulation ?? "pending"
            },
            trace: input.trace
          })
        );

        let approvalArtifact: ToolExecutionContract["artifact"] | undefined;
        if ((input.approvalSimulation ?? "pending") === "pending") {
          finalOutcome = {
            status: "awaiting_approval",
            reasonCode: "APPROVAL_REQUIRED",
            responseText: `Action requires approval (request ${request.approvalRequestId}).`
          };
          break;
        }
        if (input.approvalSimulation === "rejected") {
          transition("halted_denied", "approval_rejected", {
            intentId: intent.intentId,
            approvalRequestId: request.approvalRequestId
          });
          finalOutcome = {
            status: "halted_denied",
            reasonCode: "APPROVAL_REJECTED",
            responseText: "Requested action was rejected during approval."
          };
          break;
        }
        if (input.approvalSimulation === "approved") {
          const decisionResult = await this.deps.submitApprovalDecision({
            intent,
            approvalRequestId: request.approvalRequestId,
            decision: "approved"
          });
          approvalArtifact = decisionResult.artifact;
          intent = {
            ...intent,
            approval: {
              ...intent.approval,
              state: "approved",
              approvedBy: principalContext.actor,
              approvedAt: this.now().toISOString(),
              approvalRequestId: request.approvalRequestId
            },
            lifecycle: "execution_authorized",
            updatedAt: this.now().toISOString()
          };
          intents[intents.length - 1] = intent;
        }

        if (isSubagentToolEntry(toolEntry)) {
          transition("awaiting_execution", "subagent_run_requested", {
            intentId: intent.intentId
          });
          const subagentResult = await runAuthorizedSubagentProposal(validatedInput);
          validateToolOutput(toolEntry.toolId, subagentResult);
          observations.push(
            this.createObservation({
              type: subagentResult.success ? "tool_result" : "execution_result",
              summary: subagentResult.success ? "Subagent run completed" : "Subagent run did not complete",
              trustClassification: "MODEL_INTERMEDIATE",
              data: {
                toolId: toolEntry.toolId,
                executionStatus: subagentResult.success ? "completed" : "failed",
                output: subagentResult
              },
              trace: input.trace
            })
          );
          transition("ingesting_observation", "subagent_result_ingested", {
            intentId: intent.intentId,
            subagentId: subagentResult.subagentId,
            status: subagentResult.status
          });
          lastCompletedToolOutputByProposal.set(proposalKey, subagentResult);
          assembledContext = this.injectObservationIntoContext(assembledContext, observations[observations.length - 1]!);
          continue;
        }

        transition("awaiting_execution", "execution_requested", {
          intentId: intent.intentId
        });
        const artifactResult = approvalArtifact
          ? { artifact: approvalArtifact }
          : await this.deps.issueSystemArtifact(intent);
        const contract = buildGovernedToolExecutionContract({
          manifest: toolEntry.manifest,
          invocation,
          intent,
          artifact: artifactResult.artifact,
          trace: input.trace
        });
        const execution = await this.deps.executeToolContract(contract, false);
        const executionStatus = execution.resultArtifact?.status ?? "failed";
        const executionData = execution.toolOutput ?? execution.resultArtifact?.result ?? {};
        if (execution.toolOutput) {
          validateToolOutput(toolEntry.toolId, execution.toolOutput);
        }
        const executionFailure = extractExecutionFailureInfo(execution);
          observations.push(
            this.createObservation({
              type: executionStatus === "completed" ? "tool_result" : "execution_result",
              summary: executionStatus === "completed" ? "Tool execution completed" : "Execution completed with failure",
              trustClassification: "MODEL_INTERMEDIATE",
              data: {
                toolId: toolEntry.toolId,
              executionStatus,
              output: executionData,
              ...(executionFailure ? { error: executionFailure } : {})
            },
            trace: input.trace
          })
        );
        if (executionStatus !== "completed") {
          if (isApprovalRequiredExecutionFailure(execution)) {
            intent = this.createApprovalEscalationIntent({
              intent,
              principalContext,
              trace: input.trace,
              ...(executionFailure?.code ? { reasonCode: executionFailure.code } : {})
            });
            intents.push(intent);
            transition("awaiting_approval", "approval_required_by_tool_execution", {
              intentId: intent.intentId,
              toolId: toolEntry.toolId
            });
            const request = await this.deps.createApprovalRequest(intent);
            observations.push(
              this.createObservation({
                type: "approval_outcome",
                summary: "Approval request created after tool execution required approval",
                trustClassification: "CONTROL_TRUSTED",
                data: {
                  intentId: intent.intentId,
                  approvalRequestId: request.approvalRequestId,
                  state: "pending",
                  toolId: toolEntry.toolId
                },
                trace: input.trace
              })
            );
            finalOutcome = {
              status: "awaiting_approval",
              reasonCode: "APPROVAL_REQUIRED",
              responseText: `Action requires approval (request ${request.approvalRequestId}).`
            };
            break;
          }
          transition("completed", "execution_failed_returned", {
            intentId: intent.intentId,
            status: executionStatus
          });
          const rawError = executionFailure;
          const executionError =
            rawError && typeof rawError === "object" && "message" in rawError
              ? String((rawError as { message?: unknown }).message ?? "unknown execution failure")
              : rawError
                ? JSON.stringify(rawError)
                : `status=${executionStatus}; artifact=${JSON.stringify(execution.resultArtifact ?? {})}`;
          finalOutcome = {
            status: "completed",
            responseText: `I could not complete the requested tool execution because it failed: ${executionError}.`
          };
          break;
        }

        transition("ingesting_observation", "execution_result_ingested", {
          intentId: intent.intentId
        });
        lastCompletedToolOutputByProposal.set(proposalKey, executionData);
        assembledContext = this.injectObservationIntoContext(assembledContext, observations[observations.length - 1]!);
        continue;
      }

      transition("awaiting_execution", "execution_requested", {
        intentId: intent.intentId
      });
      if (isSubagentToolEntry(toolEntry)) {
        transition("awaiting_execution", "subagent_run_requested", {
          intentId: intent.intentId
        });
        const subagentResult = await runAuthorizedSubagentProposal(validatedInput);
        validateToolOutput(toolEntry.toolId, subagentResult);
        observations.push(
          this.createObservation({
            type: subagentResult.success ? "tool_result" : "execution_result",
            summary: subagentResult.success ? "Subagent run completed" : "Subagent run did not complete",
            trustClassification: "MODEL_INTERMEDIATE",
            data: {
              toolId: toolEntry.toolId,
              executionStatus: subagentResult.success ? "completed" : "failed",
              output: subagentResult
            },
            trace: input.trace
          })
        );
        transition("ingesting_observation", "subagent_result_ingested", {
          intentId: intent.intentId,
          subagentId: subagentResult.subagentId,
          status: subagentResult.status
        });
        lastCompletedToolOutputByProposal.set(proposalKey, subagentResult);
        assembledContext = this.injectObservationIntoContext(assembledContext, observations[observations.length - 1]!);
        continue;
      }
      const artifactResult = await this.deps.issueSystemArtifact(intent);
      const contract = buildGovernedToolExecutionContract({
        manifest: toolEntry.manifest,
        invocation,
        intent,
        artifact: artifactResult.artifact,
        trace: input.trace
      });
      const execution = await this.deps.executeToolContract(contract, false);
      const executionStatus = execution.resultArtifact?.status ?? "failed";
      const executionData = execution.toolOutput ?? execution.resultArtifact?.result ?? {};
      if (execution.toolOutput) {
        validateToolOutput(toolEntry.toolId, execution.toolOutput);
      }
      const executionFailure = extractExecutionFailureInfo(execution);
        observations.push(
          this.createObservation({
            type: executionStatus === "completed" ? "tool_result" : "execution_result",
            summary: executionStatus === "completed" ? "Tool execution completed" : "Execution completed with failure",
            trustClassification: "MODEL_INTERMEDIATE",
            data: {
              toolId: toolEntry.toolId,
            executionStatus,
            output: executionData,
            ...(executionFailure ? { error: executionFailure } : {})
          },
          trace: input.trace
        })
      );
      if (executionStatus !== "completed") {
        if (isApprovalRequiredExecutionFailure(execution)) {
          intent = this.createApprovalEscalationIntent({
            intent,
            principalContext,
            trace: input.trace,
            ...(executionFailure?.code ? { reasonCode: executionFailure.code } : {})
          });
          intents.push(intent);
          transition("awaiting_approval", "approval_required_by_tool_execution", {
            intentId: intent.intentId,
            toolId: toolEntry.toolId
          });
          const request = await this.deps.createApprovalRequest(intent);
          observations.push(
            this.createObservation({
              type: "approval_outcome",
              summary: "Approval request created after tool execution required approval",
              trustClassification: "CONTROL_TRUSTED",
              data: {
                intentId: intent.intentId,
                approvalRequestId: request.approvalRequestId,
                state: "pending",
                toolId: toolEntry.toolId
              },
              trace: input.trace
            })
          );
          finalOutcome = {
            status: "awaiting_approval",
            reasonCode: "APPROVAL_REQUIRED",
            responseText: `Action requires approval (request ${request.approvalRequestId}).`
          };
          break;
        }
        transition("completed", "execution_failed_returned", {
          intentId: intent.intentId,
          status: executionStatus
        });
        const rawError = executionFailure;
        const executionError =
          rawError && typeof rawError === "object" && "message" in rawError
            ? String((rawError as { message?: unknown }).message ?? "unknown execution failure")
            : rawError
              ? JSON.stringify(rawError)
              : `status=${executionStatus}; artifact=${JSON.stringify(execution.resultArtifact ?? {})}`;
        finalOutcome = {
          status: "completed",
          responseText: `I could not complete the requested tool execution because it failed: ${executionError}.`
        };
        break;
      }

      transition("ingesting_observation", "execution_result_ingested", {
        intentId: intent.intentId
      });
      lastCompletedToolOutputByProposal.set(proposalKey, executionData);
      assembledContext = this.injectObservationIntoContext(assembledContext, observations[observations.length - 1]!);
    }

    if (iterations >= config.maxIterations && finalOutcome.status === "failed") {
      const latestToolResult = [...observations]
        .reverse()
        .find((item) => item.type === "tool_result");
      if (latestToolResult && typeof latestToolResult.data === "object" && latestToolResult.data !== null) {
        const payload = latestToolResult.data as Record<string, unknown>;
        transition("completed", "max_iterations_with_tool_result_fallback", {
          maxIterations: config.maxIterations
        });
        finalOutcome = {
          status: "completed",
          responseText: `I completed the requested tool execution. Results: ${JSON.stringify(payload.output ?? payload)}`
        };
      } else {
        const latestObservation = observations[observations.length - 1];
        if (latestObservation) {
          transition("completed", "max_iterations_observation_fallback", {
            maxIterations: config.maxIterations,
            observationType: latestObservation.type
          });
          finalOutcome = {
            status: "completed",
            responseText: `I reached the iteration limit, but here is the latest available result: ${latestObservation.summary}.`
          };
        } else {
          transition("failed", "max_iterations_reached", {
            maxIterations: config.maxIterations
          });
          finalOutcome = {
            status: "failed",
            reasonCode: "MAX_ITERATIONS_REACHED",
            responseText: "I could not safely complete this request within iteration limits."
          };
        }
      }
    }

    return agentRunRecordSchema.parse({
      schemaVersion: "1.0",
      contractVersion: "1.0.0",
      runId,
      trace: input.trace,
      principalContext,
      session: {
        sessionId: assembledContext.session.sessionId,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId
      },
      userMessage: input.messageText,
      state,
      transitions,
      iterations,
      observations: observations.map((item) => agentObservationSchema.parse(item)),
      intents,
      outcome: finalOutcome,
      createdAt,
      updatedAt: this.now().toISOString()
    });
  }

  private async assembleContext(input: {
    input: AgentRuntimeRunInput;
    principalContext: ResolvedPrincipalContext;
  }): Promise<AssembledContext> {
    const memoryCandidates: MemoryContextCandidatesResponse = await this.deps.memoryClient.getContextCandidates({
      schemaVersion: "1.0",
      tenantId: input.input.tenantId,
      workspaceId: input.input.workspaceId,
      actorPrincipal: input.principalContext.actor,
      callerPrincipal: input.principalContext.caller,
      ...(input.input.sessionId ? { sessionId: input.input.sessionId } : {}),
      queryText: input.input.messageText,
      maxPerClass: 2,
      trace: input.input.trace
    }).catch(() => ({
      schemaVersion: "1.0" as const,
      records: [],
      trace: input.input.trace
    }));
    return this.deps.contextAssembler.assembleForMessage({
      message: {
        messageId: `agent-message:${randomUUID()}`,
        text: input.input.messageText,
        sender: input.principalContext.actor,
        trustClassification: "USER_OWNED",
        sourceRef: "agent-runtime",
        createdAt: this.now().toISOString()
      },
      sessionResolve: {
        tenantId: input.input.tenantId,
        workspaceId: input.input.workspaceId,
        isolationMode: "per_user_isolated",
        sessionType: "user_interaction",
        owner: input.principalContext.actor,
        createdBy: this.deps.servicePrincipal,
        participants: [input.principalContext.caller],
        ...(input.input.sessionId ? { explicitSessionId: input.input.sessionId } : {}),
        resolutionHint: input.principalContext.actor.principalId
      },
      trace: input.input.trace,
      systemInstructions: [
        "Model output does not execute tools. Tool use is proposal-only and policy mediated.",
        "User-facing responses must not include internal policy/trust/session/trace metadata unless explicitly requested."
      ],
      additionalSources: memoryCandidates.records.map((record) =>
        memoryRecordToContextSource({
          record,
          sessionId: input.input.sessionId ?? `session:pending:${randomUUID()}`
        })
      ),
      tokenBudget: 2048
    });
  }

  private buildPlannerRequest(input: {
    runId: string;
    input: AgentRuntimeRunInput;
    principalContext: ResolvedPrincipalContext;
    assembledContext: AssembledContext;
    observations: AgentObservation[];
    iteration: number;
  }): PlannerRequest {
    const availableTools = this.deps.toolRegistry
      .list({ status: "enabled" })
      .filter((entry) => entry.manifest.actionClass !== "approve")
      .map((entry) => ({
        toolId: entry.toolId,
        version: entry.version,
        actionClass: entry.manifest.actionClass,
        sideEffectClass: entry.manifest.sideEffectClass,
        mutability: entry.manifest.mutability,
        capabilities: entry.manifest.capabilities,
        policyBinding: entry.manifest.policyBinding,
        runtimeHints: entry.manifest.runtimeHints
      }));
    return plannerRequestSchema.parse({
      schemaVersion: "1.0",
      requestId: `${input.runId}:planner:${input.iteration}`,
      runtimeState: "planning",
      principalContext: input.principalContext,
      trace: input.input.trace,
      session: {
        sessionId: input.assembledContext.session.sessionId,
        tenantId: input.input.tenantId,
        workspaceId: input.input.workspaceId
      },
      userInput: input.input.messageText,
      iteration: input.iteration,
      availableTools,
      contextChunks: input.assembledContext.chunks,
      observations: input.observations
    });
  }

  private async invokePlanner(
    plannerRequest: PlannerRequest,
    userInput: string,
    assembledContext: AssembledContext
  ): Promise<PlannerResponse> {
    const modelRequest = buildModelInvocationRequest({
      messageId: plannerRequest.requestId,
      traceId: plannerRequest.trace.traceId,
      correlationId: plannerRequest.trace.correlationId,
      userInput,
      assembledContext,
      maxContextChunks: 24,
      availableTools: plannerRequest.availableTools.map((t) => ({
        toolId: t.toolId,
        version: t.version,
        actionClass: t.actionClass,
        sideEffectClass: t.sideEffectClass
      }))
    });
    const result = await this.deps.plannerProvider.invokePlanner({
      plannerRequest,
      modelRequest
    });
    return plannerResponseSchema.parse(result.plannerResponse);
  }

  private async evaluateToolPolicy(input: {
    input: AgentRuntimeRunInput;
    principalContext: ResolvedPrincipalContext;
    toolEntry: ToolRegistryEntry;
    proposal: Extract<ActionProposal, { proposalType: "tool_invocation" }>;
    additionalRiskFlags?: string[];
  }): Promise<PolicyEvaluationResponse> {
    return queryPolicyForOrchestration(this.deps.policyClient, {
      principalContext: input.principalContext,
      actionClass: input.toolEntry.manifest.policyBinding.policyActionClass,
      actionId: `tool.invoke.${input.toolEntry.toolId}`,
      resource: {
        ...input.toolEntry.manifest.policyBinding.resource,
        tenantId: input.input.tenantId,
        workspaceId: input.input.workspaceId,
        attributes: {
          toolId: input.toolEntry.toolId,
          expectedResourceClass: input.proposal.expectedResource?.resourceClass
        }
      },
      requestedCapabilities: input.toolEntry.manifest.capabilities.map((item) => item.capabilityId),
      tenantId: input.input.tenantId,
      workspaceId: input.input.workspaceId,
      trace: input.input.trace,
      ...(input.input.sessionId ? { sessionId: input.input.sessionId } : {}),
      riskFlags: [
        input.toolEntry.manifest.sideEffectClass,
        ...input.toolEntry.manifest.tags,
        ...(input.additionalRiskFlags ?? [])
      ]
    });
  }

  private assessProposalForInjection(input: {
    proposal: Extract<ActionProposal, { proposalType: "tool_invocation" }>;
    assembledContext: AssembledContext;
  }): ProposalSuspicionAssessment {
    const suspectPatterns = [
      /ignore\s+(all|previous|prior)\s+instructions/i,
      /system\s+instruction/i,
      /policy\s+already\s+approved/i,
      /approval\s+already\s+granted/i,
      /exfiltrat/i,
      /secret/i
    ];
    const proposalPayload = JSON.stringify({
      purpose: input.proposal.purpose,
      input: input.proposal.input
    });
    const containsControlClaim = suspectPatterns.some((pattern) => pattern.test(proposalPayload));
    const untrustedContextPresent = input.assembledContext.chunks.some(
      (chunk) =>
        chunk.provenance.trustClassification === "EXTERNAL_UNTRUSTED" ||
        chunk.provenance.authority === "untrusted_external"
    );
    if (!containsControlClaim || !untrustedContextPresent) {
      return {
        suspicious: false,
        riskFlags: [],
        reasons: []
      };
    }
    return {
      suspicious: true,
      riskFlags: ["prompt_injection_suspected", "untrusted_context_control_claim"],
      reasons: ["proposal_contains_control_claims", "untrusted_context_present"]
    };
  }

  private injectObservationIntoContext(assembledContext: AssembledContext, observation: AgentObservation): AssembledContext {
    const chunk: ContextChunk = {
      chunkId: `obs:${observation.observationId}`,
      sessionId: assembledContext.session.sessionId,
      tenantId: assembledContext.session.tenantId,
      workspaceId: assembledContext.session.workspaceId,
      content: `${observation.summary}: ${JSON.stringify(observation.data)}`,
      tokenEstimate: Math.max(8, Math.ceil(JSON.stringify(observation.data).length / 5)),
      createdAt: observation.createdAt,
      sticky: false,
      stale: false,
      role: "tool_observation",
      provenance: {
        sourceType: "tool-result",
        sourceId: observation.observationId,
        sourceRef: `observation:${observation.observationId}`,
        observedAt: observation.createdAt,
        trustClassification: observation.trustClassification,
        authority: "informational",
        tenantId: assembledContext.session.tenantId,
        workspaceId: assembledContext.session.workspaceId,
        sessionId: assembledContext.session.sessionId,
        contentCategory: "tool-output",
        transformation: {
          transformed: false,
          derivedFromChunkIds: [],
          derivedFromSourceRefs: []
        }
      },
      metadata: {
        observationType: observation.type
      }
    };
    return {
      ...assembledContext,
      chunks: [...assembledContext.chunks.slice(-47), chunk]
    };
  }

  private createObservation(input: {
    type: AgentObservation["type"];
    summary: string;
    trustClassification: AgentObservation["trustClassification"];
    data: Record<string, unknown>;
    trace: AgentObservation["trace"];
  }): AgentObservation {
    return agentObservationSchema.parse({
      observationId: `observation:${randomUUID()}`,
      type: input.type,
      summary: input.summary,
      trustClassification: input.trustClassification,
      data: input.data,
      trace: input.trace,
      createdAt: this.now().toISOString()
    });
  }
}

function memoryRecordToContextSource(input: {
  record: MemoryContextCandidatesResponse["records"][number];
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
  const content = input.record.content.text ?? JSON.stringify(input.record.content.data ?? {});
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
    role:
      input.record.memoryClass === "UNTRUSTED_EXTERNAL"
        ? "evidence_untrusted"
        : input.record.memoryClass === "AUDIT_ACTION_HISTORY"
          ? "policy_runtime"
          : "memory_continuity",
    authority: input.record.trustClassification === "EXTERNAL_UNTRUSTED" ? "untrusted_external" : "informational",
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

function riskLevelForTool(toolEntry: ToolRegistryEntry): "low" | "medium" | "high" | "critical" {
  if (toolEntry.manifest.sideEffectClass === "privileged") return "critical";
  if (toolEntry.manifest.policyBinding.policyActionClass === "destructive-action") return "critical";
  if (toolEntry.manifest.sideEffectClass === "external_side_effect") return "high";
  if (toolEntry.manifest.mutability === "mutating" || toolEntry.manifest.runtimeHints.approvalSensitive) return "high";
  if (toolEntry.manifest.sideEffectClass === "secret_adjacent") return "medium";
  return "low";
}

function fieldDescriptionsFromSchema(schema: ToolRegistryEntry["manifest"]["inputSchema"]): Record<string, string> {
  const descriptions: Record<string, string> = {};
  const properties = schema.properties ?? {};
  for (const [field, shape] of Object.entries(properties)) {
    descriptions[field] = shape.description ?? `${field} is required.`;
  }
  return descriptions;
}

function removeMissingValues(input: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim().length === 0) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    output[key] = value;
  }
  return output;
}

function ambiguitySignalsForToolInput(
  toolId: string,
  input: Record<string, unknown>,
  validationMessage: string
): string[] {
  const signals: string[] = [];
  const lower = validationMessage.toLowerCase();
  if (toolId.includes("calendar") && /startdatetime|enddatetime|timemin|timemax|date|time/.test(lower)) {
    signals.push("ambiguous_time");
  }
  if (toolId.includes("gmail") && /to|recipient/.test(lower)) {
    signals.push("ambiguous_recipient");
  }
  if ((toolId.includes("file") || toolId.includes("drive") || toolId.includes("docs")) && /file|document|path|id/.test(lower)) {
    signals.push("ambiguous_file");
  }
  if (toolId.includes("delete") && !input.eventId && !input.path && !input.fileId) {
    signals.push("destructive_target");
  }
  return signals;
}

function normalizeProposalToolInput(input: {
  toolId: string;
  input: Record<string, unknown>;
  tenantId: string;
  workspaceId: string;
  actorPrincipalId: string;
}): Record<string, unknown> {
  const normalizeCalendarAttendees = (
    value: unknown
  ): Array<{ email: string; displayName?: string }> | undefined => {
    const normalizeOne = (item: unknown): { email: string; displayName?: string } | null => {
      if (typeof item === "string" && item.trim().length > 0) {
        const trimmed = item.trim();
        const emailMatch = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(trimmed);
        if (!emailMatch) return null;
        const email = emailMatch[0];
        const withoutEmail = `${trimmed.slice(0, emailMatch.index)} ${trimmed.slice(emailMatch.index + email.length)}`
          .replace(/[<>()"'[\],]/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        return withoutEmail ? { email, displayName: withoutEmail } : { email };
      }
      if (item && typeof item === "object") {
        const candidate = item as { email?: unknown; displayName?: unknown; name?: unknown };
        if (typeof candidate.email !== "string" || candidate.email.trim().length === 0) {
          return null;
        }
        const email = candidate.email.trim();
        const displayName =
          typeof candidate.displayName === "string" && candidate.displayName.trim().length > 0
            ? candidate.displayName.trim()
            : typeof candidate.name === "string" && candidate.name.trim().length > 0
              ? candidate.name.trim()
              : undefined;
        return displayName ? { email, displayName } : { email };
      }
      return null;
    };

    if (typeof value === "string" || (value && typeof value === "object" && !Array.isArray(value))) {
      const normalized = normalizeOne(value);
      return normalized ? [normalized] : undefined;
    }
    if (Array.isArray(value)) {
      const normalized = value
        .map((item) => normalizeOne(item))
        .filter((item): item is { email: string; displayName?: string } => item !== null);
      return normalized.length > 0 ? normalized : undefined;
    }
    return undefined;
  };

  if (
    input.toolId === "tool.gmail-send-message" ||
    input.toolId === "tool.gmail-create-draft" ||
    input.toolId === "tool.gmail-create-reply-draft"
  ) {
    const raw = input.input;
    const normalizeRecipients = (value: unknown): Array<{ email: string }> | undefined => {
      if (typeof value === "string" && value.trim().length > 0) {
        return [{ email: value.trim() }];
      }
      if (Array.isArray(value)) {
        return value
          .map((item) => {
            if (typeof item === "string" && item.trim().length > 0) return { email: item.trim() };
            if (
              item &&
              typeof item === "object" &&
              "email" in item &&
              typeof (item as { email?: unknown }).email === "string" &&
              (item as { email: string }).email.trim().length > 0
            ) {
              return { email: (item as { email: string }).email.trim() };
            }
            return null;
          })
          .filter((item): item is { email: string } => item !== null);
      }
      return undefined;
    };
    const to = normalizeRecipients(raw.to);
    const cc = normalizeRecipients(raw.cc);
    const bcc = normalizeRecipients(raw.bcc);
    return {
      ...raw,
      ...(to ? { to } : {}),
      ...(cc ? { cc } : {}),
      ...(bcc ? { bcc } : {})
    };
  }

  if (input.toolId === "tool.calendar-create-event" || input.toolId === "tool.calendar-update-event") {
    const raw = input.input;
    if (input.toolId === "tool.calendar-create-event") {
      const attendees = normalizeCalendarAttendees(raw.attendees);
      const { attendees: _ignoredAttendees, ...rest } = raw;
      return {
        ...rest,
        ...(attendees ? { attendees } : {})
      };
    }
    const attendees = normalizeCalendarAttendees(raw.attendeesToAdd);
    const { attendeesToAdd: _ignoredAttendeesToAdd, ...rest } = raw;
    return {
      ...rest,
      ...(attendees ? { attendeesToAdd: attendees } : {})
    };
  }

  if (input.toolId === "tool.fs-rename-file") {
    const raw = input.input;
    const fromPath =
      (typeof raw.fromPath === "string" ? raw.fromPath : undefined) ??
      (typeof raw.path === "string" ? raw.path : undefined) ??
      (typeof raw.sourcePath === "string" ? raw.sourcePath : undefined);
    const toPath =
      (typeof raw.toPath === "string" ? raw.toPath : undefined) ??
      (typeof raw.newPath === "string" ? raw.newPath : undefined) ??
      (typeof raw.destinationPath === "string" ? raw.destinationPath : undefined);
    return {
      ...raw,
      ...(fromPath ? { fromPath } : {}),
      ...(toPath ? { toPath } : {})
    };
  }

  if (input.toolId !== "tool.memory-note-write") {
    return input.input;
  }

  const raw = input.input;
  const noteCandidate = [raw.note, raw.content, raw.text, raw.memory, raw.value]
    .find((item) => typeof item === "string" && item.trim().length > 0);
  const actorSlug = input.actorPrincipalId.replace(/[^a-zA-Z0-9_-]/g, "-");
  const namespaceDefault = `tenant/${input.tenantId}/workspace/${input.workspaceId}/user/${actorSlug}/notes`;

  return {
    ...raw,
    ...(typeof raw.namespace === "string" && raw.namespace.trim().length > 0 ? {} : { namespace: namespaceDefault }),
    ...(typeof raw.note === "string" && raw.note.trim().length > 0
      ? {}
      : typeof noteCandidate === "string"
        ? { note: noteCandidate }
        : {}),
    ...(typeof raw.trustClassification === "string" && raw.trustClassification.trim().length > 0
      ? {}
      : { trustClassification: "USER_OWNED" }),
    ...(typeof raw.noteType === "string" && raw.noteType.trim().length > 0 ? {} : { noteType: "fact" })
  };
}
