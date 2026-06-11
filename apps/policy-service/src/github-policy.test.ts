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

test("GitHub read tool is allowed for the orchestrator", async () => {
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
    action: { actionClass: "read", actionId: "tool.invoke.tool.github-list-repos", attributes: {} },
    resource: {
      resourceClass: "service-endpoint",
      resourceId: "integration:github",
      tenantId: "tenant-a",
      workspaceId: "workspace-a",
      attributes: {}
    },
    requestedCapabilities: [
      {
        capabilityId: "integration.github.read",
        scope: { tenantId: "tenant-a", workspaceId: "workspace-a", resourceClass: "service-endpoint" },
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
  const result = evaluatePolicy(policySet, request, { defaultDecisionTtlSeconds: 300 });
  assert.equal(result.response.decision, "ALLOW");
  assert.equal(result.response.approvalRequired, false);
});
