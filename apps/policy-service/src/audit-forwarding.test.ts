import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createAuditEvent,
  createPolicyEvaluationRequest,
  policySetSchema,
  type PolicyEvaluationRequest,
  type PolicySet
} from "@manasvi/contracts";

import { evaluatePolicy } from "./policy-engine.js";
import { buildPolicyDecisionAuditInput } from "./audit-forwarding.js";

async function loadPolicySet(): Promise<PolicySet> {
  const here = dirname(fileURLToPath(import.meta.url));
  const path = join(here, "../../../configs/policies/default-policy-set.json");
  const raw = await readFile(path, "utf8");
  return policySetSchema.parse(JSON.parse(raw));
}

function request(input: {
  actionClass: PolicyEvaluationRequest["action"]["actionClass"];
  resourceClass: PolicyEvaluationRequest["resource"]["resourceClass"];
  resourceId: string;
}): PolicyEvaluationRequest {
  return createPolicyEvaluationRequest({
    requestingService: { principalType: "service", principalId: "service:orchestrator-service" },
    principalContext: {
      caller: { principalType: "service", principalId: "service:orchestrator-service" },
      actor: { principalType: "human_user", principalId: "user:alice" },
      tenantId: "tenant-a",
      workspaceId: "workspace-a",
      scopes: ["agent.invoke"],
      authnStrength: "strong",
      authenticated: true
    },
    action: { actionClass: input.actionClass, actionId: "test.action", attributes: {} },
    resource: {
      resourceClass: input.resourceClass,
      resourceId: input.resourceId,
      tenantId: "tenant-a",
      workspaceId: "workspace-a",
      attributes: {}
    },
    requestedCapabilities: [
      {
        capabilityId: "agent.invoke",
        scope: { tenantId: "tenant-a", workspaceId: "workspace-a", resourceClass: input.resourceClass },
        constraints: {}
      }
    ],
    tenantId: "tenant-a",
    workspaceId: "workspace-a",
    approval: { approvalPresent: false, skipApprovalRequested: false },
    risk: { declaredLevel: "medium", flags: [], requireExplicitRiskPolicy: true },
    environment: { attributes: {} },
    trace: { traceId: randomUUID(), correlationId: randomUUID() }
  });
}

test("allow decision maps to a valid policy.decision.allow audit event", async () => {
  const policySet = await loadPolicySet();
  const req = request({
    actionClass: "invoke",
    resourceClass: "agent-definition",
    resourceId: "agent:default-planner"
  });
  const result = evaluatePolicy(policySet, req, { defaultDecisionTtlSeconds: 300 });
  assert.equal(result.response.decision, "ALLOW");

  const input = buildPolicyDecisionAuditInput({
    request: req,
    response: result.response,
    scopeKey: "default",
    trace: { traceId: req.trace.traceId, correlationId: req.trace.correlationId }
  });
  assert.equal(input.eventType, "policy.decision.allow");
  assert.equal(input.decisionOutcome, "allow");
  assert.equal(input.producingService, "policy-service");
  assert.equal(input.payload?.decisionId, result.response.decisionId);

  // Must produce a schema-valid audit event (the audit service would reject otherwise).
  const event = createAuditEvent(input);
  assert.equal(event.eventType, "policy.decision.allow");
  assert.equal(event.tenantId, "tenant-a");
  assert.equal(event.resource?.resourceId, "agent:default-planner");
});

test("deny decision maps to policy.decision.deny with warn severity", async () => {
  const policySet = await loadPolicySet();
  // An unknown sensitive action with no matching policy denies by default.
  const req = request({
    actionClass: "destructive-action",
    resourceClass: "filesystem-zone",
    resourceId: "fs:/etc"
  });
  const result = evaluatePolicy(policySet, req, { defaultDecisionTtlSeconds: 300 });
  assert.equal(result.response.decision, "DENY");

  const input = buildPolicyDecisionAuditInput({
    request: req,
    response: result.response,
    scopeKey: "default",
    trace: { traceId: req.trace.traceId, correlationId: req.trace.correlationId }
  });
  assert.equal(input.eventType, "policy.decision.deny");
  assert.equal(input.decisionOutcome, "deny");
  assert.equal(input.severity, "warn");
  assert.ok((input.reasonCodes ?? []).length > 0);

  const event = createAuditEvent(input);
  assert.equal(event.eventType, "policy.decision.deny");
});
