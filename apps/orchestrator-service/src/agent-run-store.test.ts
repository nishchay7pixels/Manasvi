import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { agentRunRecordSchema, type AgentRunRecord } from "@manasvi/contracts";

import { DurableAgentRunStore } from "./agent-run-store.js";

function baseRun(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  const now = "2026-05-01T00:00:00.000Z";
  const trace = {
    traceId: "11111111-1111-4111-8111-111111111111",
    correlationId: "22222222-2222-4222-8222-222222222222"
  };
  return agentRunRecordSchema.parse({
    schemaVersion: "1.0",
    contractVersion: "1.0.0",
    runId: "run:test",
    trace,
    principalContext: {
      caller: {
        principalId: "service:orchestrator-service",
        principalType: "service"
      },
      actor: {
        principalId: "user:alice",
        principalType: "human_user"
      },
      tenantId: "tenant-local",
      workspaceId: "workspace-local",
      scopes: [],
      authnStrength: "strong",
      authenticated: true
    },
    session: {
      sessionId: "session:test",
      tenantId: "tenant-local",
      workspaceId: "workspace-local"
    },
    userMessage: "Run the approved action",
    state: "awaiting_approval",
    transitions: [],
    iterations: 1,
    observations: [
      {
        observationId: "obs:approval",
        type: "approval_outcome",
        summary: "Approval request created",
        trustClassification: "CONTROL_TRUSTED",
        data: {
          approvalRequestId: "approval-request:test",
          intentId: "intent:test",
          state: "pending"
        },
        trace,
        createdAt: now
      }
    ],
    intents: [],
    outcome: {
      status: "awaiting_approval",
      reasonCode: "APPROVAL_REQUIRED",
      responseText: "Action requires approval."
    },
    createdAt: now,
    updatedAt: now,
    ...overrides
  });
}

test("durable agent run store reloads awaiting approval runs and terminal updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "manasvi-agent-runs-"));
  const filePath = join(dir, "runs.jsonl");
  const first = new DurableAgentRunStore({ filePath });
  await first.load();
  await first.persistRun({
    run: baseRun(),
    status: "awaiting_approval",
    conversationKey: "tenant|workspace|user|channel",
    approvalRequestId: "approval-request:test",
    pendingIntentId: "intent:test"
  });

  const second = new DurableAgentRunStore({ filePath });
  await second.load();
  assert.equal(second.getByRunId("run:test")?.status, "awaiting_approval");
  assert.equal(second.getByApprovalRequestId("approval-request:test")?.runId, "run:test");
  assert.equal(second.getAwaitingByConversationKey("tenant|workspace|user|channel")?.runId, "run:test");

  const completedRun = baseRun({
    state: "completed",
    outcome: {
      status: "completed",
      responseText: "Done."
    },
    updatedAt: "2026-05-01T00:01:00.000Z"
  });
  await second.persistRun({
    run: completedRun,
    status: "completed",
    approvalRequestId: "approval-request:test",
    pendingIntentId: "intent:test"
  });

  const third = new DurableAgentRunStore({ filePath });
  await third.load();
  assert.equal(third.getByRunId("run:test")?.status, "completed");
  assert.equal(third.getAwaitingByConversationKey("tenant|workspace|user|channel"), undefined);
});
