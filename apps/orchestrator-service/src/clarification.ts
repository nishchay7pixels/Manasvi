import { randomUUID } from "node:crypto";

import {
  type ClarificationMissingField,
  type ClarificationReason,
  type ClarificationRequiredDecision,
  type PendingClarification,
  pendingClarificationSchema
} from "@manasvi/contracts";

export type ClarificationRiskLevel = "low" | "medium" | "high" | "critical";

export type ClarificationPolicyInput = {
  capabilityId?: string;
  toolName?: string;
  input: Record<string, unknown>;
  requiredFields: string[];
  riskLevel: ClarificationRiskLevel;
  ambiguitySignals?: string[];
  fieldDescriptions?: Record<string, string>;
};

export type ClarificationPolicyResult = {
  shouldAsk: boolean;
  reason?: ClarificationReason;
  question?: string;
  expectedAnswer?: ClarificationRequiredDecision["expectedAnswer"];
  missingFields?: ClarificationMissingField[];
};

export interface PendingClarificationStore {
  create(input: Omit<PendingClarification, "status" | "createdAt">): Promise<PendingClarification>;
  getPendingForSession(input: { sessionId: string; principalId?: string; now?: Date }): Promise<PendingClarification | null>;
  getById(clarificationId: string): Promise<PendingClarification | null>;
  markAnswered(clarificationId: string): Promise<void>;
  cancel(clarificationId: string): Promise<void>;
  listPending(): Promise<PendingClarification[]>;
}

export class InMemoryPendingClarificationStore implements PendingClarificationStore {
  private readonly records = new Map<string, PendingClarification>();

  async create(input: Omit<PendingClarification, "status" | "createdAt">): Promise<PendingClarification> {
    const record = pendingClarificationSchema.parse({
      ...input,
      status: "pending",
      createdAt: new Date().toISOString()
    });
    this.records.set(record.clarificationId, record);
    return record;
  }

  async getPendingForSession(input: { sessionId: string; principalId?: string; now?: Date }): Promise<PendingClarification | null> {
    const now = input.now ?? new Date();
    for (const record of this.records.values()) {
      if (record.status !== "pending") continue;
      if (record.sessionId !== input.sessionId) continue;
      if (input.principalId && record.principalId && record.principalId !== input.principalId) continue;
      if (record.expiresAt && Date.parse(record.expiresAt) <= now.getTime()) {
        this.records.set(record.clarificationId, { ...record, status: "expired" });
        continue;
      }
      return record;
    }
    return null;
  }

  async getById(clarificationId: string): Promise<PendingClarification | null> {
    return this.records.get(clarificationId) ?? null;
  }

  async markAnswered(clarificationId: string): Promise<void> {
    const record = this.records.get(clarificationId);
    if (record) {
      this.records.set(clarificationId, { ...record, status: "answered" });
    }
  }

  async cancel(clarificationId: string): Promise<void> {
    const record = this.records.get(clarificationId);
    if (record) {
      this.records.set(clarificationId, { ...record, status: "cancelled" });
    }
  }

  async listPending(): Promise<PendingClarification[]> {
    return [...this.records.values()].filter((record) => record.status === "pending");
  }
}

export function evaluateClarificationPolicy(input: ClarificationPolicyInput): ClarificationPolicyResult {
  const missingFields = input.requiredFields
    .filter((field) => isMissing(input.input[field]))
    .map((field) => ({
      field,
      description: input.fieldDescriptions?.[field] ?? `${field} is required before this action can run.`,
      required: true
    }));

  const ambiguitySignals = input.ambiguitySignals ?? [];
  const destructive = input.riskLevel === "critical" || ambiguitySignals.includes("destructive_target");
  const ambiguousRecipient = ambiguitySignals.includes("ambiguous_recipient");
  const ambiguousFile = ambiguitySignals.includes("ambiguous_file");
  const ambiguousTime = ambiguitySignals.includes("ambiguous_time");
  const ambiguousTool = ambiguitySignals.includes("ambiguous_tool");

  if (missingFields.length > 0) {
    return {
      shouldAsk: true,
      reason: pickMissingReason(input.toolName, missingFields),
      question: buildMissingFieldQuestion(input.toolName, missingFields),
      expectedAnswer: expectedAnswerForMissingFields(missingFields),
      missingFields
    };
  }

  if (destructive) {
    return {
      shouldAsk: true,
      reason: "risk_requires_confirmation",
      question: "Which exact target should I use for this risky action?",
      expectedAnswer: { type: "text" }
    };
  }

  if (ambiguousRecipient) {
    return {
      shouldAsk: true,
      reason: "ambiguous_recipient",
      question: "Which recipient do you mean?",
      expectedAnswer: { type: "text" }
    };
  }

  if (ambiguousFile) {
    return {
      shouldAsk: true,
      reason: "ambiguous_file",
      question: "Which file should I use?",
      expectedAnswer: { type: "file_reference" }
    };
  }

  if (ambiguousTime) {
    return {
      shouldAsk: true,
      reason: "ambiguous_time",
      question: "What time should I use?",
      expectedAnswer: { type: "datetime" }
    };
  }

  if (ambiguousTool) {
    return {
      shouldAsk: true,
      reason: "ambiguous_tool",
      question: "Which action do you want me to take?",
      expectedAnswer: { type: "text" }
    };
  }

  return { shouldAsk: false };
}

export function createClarificationDecision(input: {
  sessionId: string;
  principalId?: string;
  originalMessage: string;
  reason: ClarificationReason;
  question: string;
  expectedAnswer?: ClarificationRequiredDecision["expectedAnswer"];
  missingFields?: ClarificationMissingField[];
  resumePlan?: ClarificationRequiredDecision["resumePlan"];
  riskLevel: ClarificationRiskLevel;
  now?: Date;
  ttlMs?: number;
}): ClarificationRequiredDecision {
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + (input.ttlMs ?? 15 * 60_000)).toISOString();
  return {
    type: "clarification_required",
    clarificationId: `clar:${randomUUID()}`,
    originalRequest: {
      text: input.originalMessage,
      sessionId: input.sessionId,
      ...(input.principalId ? { principalId: input.principalId } : {})
    },
    reason: input.reason,
    question: input.question,
    ...(input.expectedAnswer ? { expectedAnswer: input.expectedAnswer } : {}),
    ...(input.missingFields ? { missingFields: input.missingFields } : {}),
    ...(input.resumePlan ? { resumePlan: input.resumePlan } : {}),
    expiresAt,
    audit: {
      riskLevel: input.riskLevel,
      toolExecutionBlocked: true,
      approvalGranted: false
    }
  };
}

export function redactedClarificationAnswer(answer: string): string {
  const trimmed = answer.trim();
  if (!trimmed) return "(empty)";
  if (trimmed.length <= 80) return trimmed.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
  return `${trimmed.slice(0, 77).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>")}...`;
}

function isMissing(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function pickMissingReason(toolName: string | undefined, missingFields: ClarificationMissingField[]): ClarificationReason {
  const fields = new Set(missingFields.map((item) => item.field));
  if (toolName?.includes("calendar") && (fields.has("startDateTime") || fields.has("endDateTime"))) {
    return "ambiguous_time";
  }
  return "missing_required_input";
}

function expectedAnswerForMissingFields(missingFields: ClarificationMissingField[]): ClarificationRequiredDecision["expectedAnswer"] {
  const fields = new Set(missingFields.map((item) => item.field));
  if (fields.has("to") || fields.has("attendees")) return { type: "email" };
  if (fields.has("startDateTime") || fields.has("endDateTime") || fields.has("timeMin") || fields.has("timeMax")) {
    return { type: "datetime" };
  }
  return { type: "text" };
}

function buildMissingFieldQuestion(toolName: string | undefined, missingFields: ClarificationMissingField[]): string {
  const fields = new Set(missingFields.map((item) => item.field));
  if (toolName === "tool.calendar-create-event") {
    if (fields.has("startDateTime") || fields.has("endDateTime")) {
      return "What time should I schedule the meeting for?";
    }
    if (fields.has("summary")) {
      return "What should I call the calendar event?";
    }
  }
  if (toolName === "tool.gmail-send-message" || toolName === "tool.gmail-create-draft") {
    if (fields.has("to") && (fields.has("body") || fields.has("subject"))) {
      return "Who should I send it to, and what should the email say?";
    }
    if (fields.has("to")) return "Who should I send it to?";
    if (fields.has("body")) return "What should the email say?";
    if (fields.has("subject")) return "What subject should I use?";
  }
  if (missingFields.length === 1) {
    return `Please provide ${missingFields[0]!.description}`;
  }
  return `Please provide the missing details: ${missingFields.map((item) => item.field).join(", ")}.`;
}
