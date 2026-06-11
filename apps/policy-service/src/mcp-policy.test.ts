import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createPolicyEvaluationRequest,
  policySetSchema,
  type PolicyEvaluationRequest,
  type PolicySet
} from "@manasvi/contracts";

import { evaluatePolicy } from "./policy-engine.js";

async function loadPolicySet(): Promise<PolicySet> {
  const here = dirname(fileURLToPath(import.meta.url));
  const path = join(here, "../../../configs/policies/default-policy-set.json");
  return policySetSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

function mcpRequest(input: {
  actionClass: "read" | "execute";
  toolRef: string;
  capabilityId: string;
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
    action: { actionClass: input.actionClass, actionId: `tool.invoke.${input.toolRef}`, attributes: {} },
    resource: {
      resourceClass: "tool-endpoint",
      resourceId: input.toolRef,
      tenantId: "tenant-a",
      workspaceId: "workspace-a",
      attributes: {}
    },
    requestedCapabilities: [
      {
        capabilityId: input.capabilityId,
        scope: { tenantId: "tenant-a", workspaceId: "workspace-a", resourceClass: "tool-endpoint" },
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

test("read-only MCP tool is allowed without approval", async () => {
  const policySet = await loadPolicySet();
  const result = evaluatePolicy(
    policySet,
    mcpRequest({ actionClass: "read", toolRef: "tool:mcp:files:read_file", capabilityId: "mcp.files.read" }),
    { defaultDecisionTtlSeconds: 300 }
  );
  assert.equal(result.response.decision, "ALLOW");
  assert.equal(result.response.approvalRequired, false);
});

test("non-read-only MCP tool requires approval", async () => {
  const policySet = await loadPolicySet();
  const result = evaluatePolicy(
    policySet,
    mcpRequest({ actionClass: "execute", toolRef: "tool:mcp:files:delete_file", capabilityId: "mcp.files.execute" }),
    { defaultDecisionTtlSeconds: 300 }
  );
  assert.equal(result.response.approvalRequired, true);
});
