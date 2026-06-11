import assert from "node:assert/strict";
import test from "node:test";

import {
  InMemoryPendingClarificationStore,
  createClarificationDecision,
  evaluateClarificationPolicy,
  redactedClarificationAnswer
} from "./clarification.js";

test("clarification policy asks for missing Gmail send body", () => {
  const result = evaluateClarificationPolicy({
    toolName: "tool.gmail-send-message",
    input: { to: [{ email: "rahul@example.com" }], subject: "Hello" },
    requiredFields: ["to", "subject", "body"],
    riskLevel: "high",
    fieldDescriptions: {
      body: "Email body is required before sending."
    }
  });

  assert.equal(result.shouldAsk, true);
  assert.equal(result.reason, "missing_required_input");
  assert.equal(result.missingFields?.[0]?.field, "body");
});

test("clarification policy asks for missing calendar time", () => {
  const result = evaluateClarificationPolicy({
    toolName: "tool.calendar-create-event",
    input: { summary: "Meeting tomorrow" },
    requiredFields: ["summary", "startDateTime", "endDateTime"],
    riskLevel: "high"
  });

  assert.equal(result.shouldAsk, true);
  assert.equal(result.reason, "ambiguous_time");
  assert.equal(result.expectedAnswer?.type, "datetime");
});

test("low-risk read with required inputs present does not ask", () => {
  const result = evaluateClarificationPolicy({
    toolName: "tool.web-search",
    input: { query: "manasvi" },
    requiredFields: ["query"],
    riskLevel: "low"
  });

  assert.equal(result.shouldAsk, false);
});

test("destructive ambiguous target triggers clarification", () => {
  const result = evaluateClarificationPolicy({
    toolName: "tool.calendar-delete-event",
    input: {},
    requiredFields: [],
    riskLevel: "critical",
    ambiguitySignals: ["destructive_target"]
  });

  assert.equal(result.shouldAsk, true);
  assert.equal(result.reason, "risk_requires_confirmation");
});

test("pending clarification store creates, retrieves, expires, answers, and cancels", async () => {
  const store = new InMemoryPendingClarificationStore();
  const decision = createClarificationDecision({
    sessionId: "session:1",
    principalId: "user:1",
    originalMessage: "Schedule a meeting tomorrow",
    reason: "ambiguous_time",
    question: "What time?",
    expectedAnswer: { type: "datetime" },
    riskLevel: "medium",
    now: new Date("2026-05-23T10:00:00.000Z"),
    ttlMs: 1000
  });
  await store.create({
    clarificationId: decision.clarificationId,
    sessionId: "session:1",
    principalId: "user:1",
    originalUserMessage: "Schedule a meeting tomorrow",
    decision,
    expiresAt: decision.expiresAt,
    clarificationLoops: 0
  });

  assert.equal(
    (
      await store.getPendingForSession({
        sessionId: "session:1",
        principalId: "user:1",
        now: new Date("2026-05-23T10:00:00.500Z")
      })
    )?.clarificationId,
    decision.clarificationId
  );
  assert.equal(
    await store.getPendingForSession({
      sessionId: "session:1",
      principalId: "user:1",
      now: new Date("2026-05-23T10:00:02.000Z")
    }),
    null
  );

  const second = createClarificationDecision({
    sessionId: "session:2",
    originalMessage: "Send email",
    reason: "missing_required_input",
    question: "What should it say?",
    riskLevel: "high"
  });
  await store.create({
    clarificationId: second.clarificationId,
    sessionId: "session:2",
    originalUserMessage: "Send email",
    decision: second,
    expiresAt: second.expiresAt,
    clarificationLoops: 0
  });
  await store.markAnswered(second.clarificationId);
  assert.equal((await store.getById(second.clarificationId))?.status, "answered");

  const third = createClarificationDecision({
    sessionId: "session:3",
    originalMessage: "Delete old files",
    reason: "risk_requires_confirmation",
    question: "Which files?",
    riskLevel: "critical"
  });
  await store.create({
    clarificationId: third.clarificationId,
    sessionId: "session:3",
    originalUserMessage: "Delete old files",
    decision: third,
    expiresAt: third.expiresAt,
    clarificationLoops: 0
  });
  await store.cancel(third.clarificationId);
  assert.equal((await store.getById(third.clarificationId))?.status, "cancelled");
});

test("clarification audit redacts sensitive answer previews", () => {
  assert.equal(redactedClarificationAnswer("Please email rahul@example.com tomorrow"), "Please email <email> tomorrow");
});
