import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createPolicyEvaluationRequest,
  policySetSchema,
  type PolicySet
} from "@manasvi/contracts";

import { evaluatePolicy } from "./policy-engine.js";

async function loadPolicySet(): Promise<PolicySet> {
  const here = dirname(fileURLToPath(import.meta.url));
  return policySetSchema.parse(
    JSON.parse(await readFile(join(here, "../../../configs/policies/default-policy-set.json"), "utf8"))
  );
}

test("subagent spawn requires approval for the orchestrator", async () => {
  const policySet = await loadPolicySet();
  const request = createPolicyEvaluationRequest({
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
    action: { actionClass: "execute", actionId: "tool.invoke.tool.subagents", attributes: {} },
    resource: {
      resourceClass: "agent-definition",
      resourceId: "agent:subagent",
      tenantId: "tenant-a",
      workspaceId: "workspace-a",
      attributes: { toolId: "tool.subagents" }
    },
    requestedCapabilities: [
      {
        capabilityId: "agent.spawn",
        scope: { tenantId: "tenant-a", workspaceId: "workspace-a", resourceClass: "agent-definition" },
        constraints: {}
      }
    ],
    tenantId: "tenant-a",
    workspaceId: "workspace-a",
    approval: { approvalPresent: false, skipApprovalRequested: false },
    risk: { declaredLevel: "high", flags: ["mutating", "subagent", "approval-required"], requireExplicitRiskPolicy: true },
    environment: { attributes: {} },
    trace: { traceId: randomUUID(), correlationId: randomUUID() }
  });

  const result = evaluatePolicy(policySet, request, { defaultDecisionTtlSeconds: 300 });
  assert.equal(result.response.decision, "REQUIRE_APPROVAL");
  assert.equal(result.response.approvalRequired, true);
  assert.equal(result.response.matchedRuleId, "require-approval-orchestrator-subagent-spawn");
});

