import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  approvalRecordSchema,
  approvalRequestSchema,
  approvedIntentArtifactSchema,
  createExecutionIntent,
  type ApprovalRecord,
  type ApprovalRequest,
  type ApprovedIntentArtifact,
  type ExecutionIntent
} from "@manasvi/contracts";
import { signExecutionIntent } from "@manasvi/executor-sdk";

import { ApprovalStateStore, type ResumeCallbackRecord } from "./approval-state-store.js";

const trace = {
  traceId: "11111111-1111-4111-8111-111111111111",
  correlationId: "22222222-2222-4222-8222-222222222222"
};
const actor = { principalId: "user:alice", principalType: "human_user" as const };
const caller = { principalId: "service:orchestrator-service", principalType: "service" as const };

function intent(): ExecutionIntent {
  const now = "2026-05-01T00:00:00.000Z";
  return signExecutionIntent(
    createExecutionIntent({
      snapshot: {
        tenantId: "tenant-local",
        workspaceId: "workspace-local",
        actor,
        caller,
        trace,
        action: {
          actionId: "tool.invoke.tool.test",
          actionClass: "execute",
          operation: "tool.test.run",
          parameters: { value: true }
        },
        target: {
          resourceClass: "execution-node",
          resourceId: "node:local",
          tenantId: "tenant-local",
          workspaceId: "workspace-local",
          attributes: { toolId: "tool.test" }
        },
        requiredCapabilities: ["runtime.execute"],
        risk: {
          score: 80,
          level: "high",
          reasons: ["test"]
        },
        policy: {
          decisionId: "policy:test",
          decision: "REQUIRE_APPROVAL",
          approvalRequired: true,
          reasonCodes: ["RULE_REQUIRES_APPROVAL"],
          policySetVersion: "test",
          policySourceRef: "test",
          auditRecordId: "audit:test"
        },
        createdByService: "orchestrator-service",
        createdAt: now,
        expiresAt: "2026-05-01T00:15:00.000Z",
        idempotencyKey: `idem:${randomUUID()}`
      },
      approval: {
        state: "pending",
        required: true,
        approvalRequestId: "approval-request:test"
      },
      lifecycle: "pending_approval"
    }),
    { keyId: "intent-k1", secret: "intent-secret", signedAt: now }
  );
}

function request(intentValue: ExecutionIntent): ApprovalRequest {
  return approvalRequestSchema.parse({
    schemaVersion: "1.0",
    approvalRequestId: "approval-request:test",
    intentId: intentValue.intentId,
    tenantId: "tenant-local",
    workspaceId: "workspace-local",
    actor,
    target: intentValue.snapshot.target,
    actionClass: intentValue.snapshot.action.actionClass,
    requestedCapabilities: intentValue.snapshot.requiredCapabilities,
    risk: { score: 80, level: "high" },
    summary: "Approve test action",
    policyReason: "RULE_REQUIRES_APPROVAL",
    state: "pending",
    createdAt: "2026-05-01T00:00:00.000Z",
    expiresAt: "2026-05-01T00:15:00.000Z",
    trace,
    intentPayloadHash: intentValue.payloadHash
  });
}

function record(intentValue: ExecutionIntent): ApprovalRecord {
  return approvalRecordSchema.parse({
    schemaVersion: "1.0",
    approvalRecordId: "approval-record:test",
    intentId: intentValue.intentId,
    intentPayloadHash: intentValue.payloadHash,
    approvalRequestId: "approval-request:test",
    decision: "approved",
    decidedBy: actor,
    decidedAt: "2026-05-01T00:01:00.000Z",
    policyDecisionId: "policy:test",
    policyAuditRecordId: "audit:test",
    riskLevel: "high",
    actionClass: "execute",
    targetResourceClass: "execution-node",
    targetResourceId: "node:local",
    trace,
    recordedByService: "approval-service",
    recordedAt: "2026-05-01T00:01:00.000Z"
  });
}

function artifact(intentValue: ExecutionIntent): ApprovedIntentArtifact {
  return approvedIntentArtifactSchema.parse({
    schemaVersion: "1.0",
    artifactId: "approved-artifact:test",
    intentId: intentValue.intentId,
    intentVersion: "1.0",
    intentPayloadHash: intentValue.payloadHash,
    approvalState: "approved",
    issuedAt: "2026-05-01T00:01:00.000Z",
    expiresAt: "2026-05-01T00:15:00.000Z",
    issuedByService: "approval-service",
    approvalRequestId: "approval-request:test",
    approvalRecordId: "approval-record:test",
    policyDecisionId: "policy:test",
    nonce: "approval-nonce:test",
    trace,
    signature: {
      algorithm: "hmac-sha256",
      keyId: "approval-k1",
      value: "signature"
    },
    tokenVersion: "1.0"
  });
}

test("approval state store reloads queue, artifacts, and resume callbacks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "manasvi-approval-state-"));
  const filePath = join(dir, "approval-state.json");
  const intentValue = intent();
  const artifactValue = artifact(intentValue);
  const callback: ResumeCallbackRecord = {
    callbackId: "approval-resume:test",
    approvalRequestId: "approval-request:test",
    intentId: intentValue.intentId,
    decision: "approved",
    artifact: artifactValue,
    status: "pending",
    attemptCount: 0,
    createdAt: "2026-05-01T00:01:00.000Z",
    updatedAt: "2026-05-01T00:01:00.000Z"
  };

  const first = new ApprovalStateStore({ filePath });
  await first.load();
  await first.save({
    requests: [request(intentValue)],
    intents: [intentValue],
    records: [record(intentValue)],
    artifacts: [artifactValue],
    auditEvents: [{ event: "approval_granted" }],
    resumeCallbacks: [callback]
  });

  const second = new ApprovalStateStore({ filePath });
  const snapshot = await second.load();
  assert.equal(snapshot.requests[0]?.approvalRequestId, "approval-request:test");
  assert.equal(snapshot.intents[0]?.intentId, intentValue.intentId);
  assert.equal(snapshot.records[0]?.approvalRecordId, "approval-record:test");
  assert.equal(snapshot.artifacts[0]?.artifactId, "approved-artifact:test");
  assert.equal(snapshot.resumeCallbacks[0]?.callbackId, "approval-resume:test");
});
