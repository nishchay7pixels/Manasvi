/**
 * SF-007: forward policy decision records to the tamper-evident audit service.
 *
 * The policy service previously kept decisions only in an in-memory ring buffer
 * (lost on restart, size-capped). This module maps a policy evaluation into a
 * structured audit event so the decision is persisted in the append-only audit
 * stream. The in-memory buffer is retained as a fast-access cache.
 */
import type {
  CreateAuditEventInput,
  PolicyEvaluationRequest,
  PolicyEvaluationResponse
} from "@manasvi/contracts";

export function buildPolicyDecisionAuditInput(input: {
  request: PolicyEvaluationRequest;
  response: PolicyEvaluationResponse;
  scopeKey: string;
  trace: { traceId: string; correlationId: string };
}): CreateAuditEventInput {
  const { request, response, scopeKey, trace } = input;

  let eventType: CreateAuditEventInput["eventType"];
  let decisionOutcome: NonNullable<CreateAuditEventInput["decisionOutcome"]>;
  let severity: CreateAuditEventInput["severity"];

  if (response.decision === "DENY") {
    eventType = "policy.decision.deny";
    decisionOutcome = "deny";
    severity = "warn";
  } else if (response.decision === "REQUIRE_APPROVAL" || response.approvalRequired) {
    eventType = "policy.decision.require_approval";
    decisionOutcome = "require_approval";
    severity = "info";
  } else if (response.decision === "CONDITIONAL_ALLOW") {
    eventType = "policy.decision.conditional_allow";
    decisionOutcome = "conditional_allow";
    severity = "info";
  } else {
    eventType = "policy.decision.allow";
    decisionOutcome = "allow";
    severity = "info";
  }

  return {
    eventType,
    producingService: "policy-service",
    traceId: trace.traceId,
    correlationId: trace.correlationId,
    severity,
    decisionOutcome,
    reasonCodes: response.reasonCodes,
    actor: request.principalContext.actor,
    caller: request.principalContext.caller,
    tenantId: request.tenantId,
    workspaceId: request.workspaceId,
    resource: {
      resourceClass: request.resource.resourceClass,
      resourceId: request.resource.resourceId,
      tenantId: request.tenantId,
      workspaceId: request.workspaceId
    },
    payload: {
      decisionId: response.decisionId,
      decision: response.decision,
      approvalRequired: response.approvalRequired,
      auditRecordId: response.auditRecordId,
      actionClass: request.action.actionClass,
      ...(response.matchedPolicyId ? { matchedPolicyId: response.matchedPolicyId } : {}),
      ...(response.matchedRuleId ? { matchedRuleId: response.matchedRuleId } : {}),
      policyScopeKey: scopeKey,
      policySetVersion: response.policySetVersion,
      riskLevel: response.risk.level
    }
  };
}
