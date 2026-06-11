import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  approvalRecordSchema,
  approvalRequestSchema,
  approvedIntentArtifactSchema,
  executionIntentSchema,
  type ApprovalRecord,
  type ApprovalRequest,
  type ApprovedIntentArtifact,
  type ExecutionIntent
} from "@manasvi/contracts";
import { z } from "zod";

export const resumeCallbackRecordSchema = z.object({
  callbackId: z.string().min(1),
  approvalRequestId: z.string().min(1),
  intentId: z.string().min(1),
  decision: z.enum(["approved", "rejected"]),
  artifact: approvedIntentArtifactSchema.optional(),
  status: z.enum(["pending", "completed", "failed"]),
  attemptCount: z.number().int().nonnegative().default(0),
  lastAttemptAt: z.string().datetime({ offset: true }).optional(),
  lastError: z.string().min(1).optional(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true })
});
export type ResumeCallbackRecord = z.infer<typeof resumeCallbackRecordSchema>;

const approvalStateSnapshotSchema = z.object({
  schemaVersion: z.literal("1.0"),
  requests: z.array(approvalRequestSchema).default([]),
  intents: z.array(executionIntentSchema).default([]),
  records: z.array(approvalRecordSchema).default([]),
  artifacts: z.array(approvedIntentArtifactSchema).default([]),
  auditEvents: z.array(z.record(z.unknown())).default([]),
  resumeCallbacks: z.array(resumeCallbackRecordSchema).default([])
});

export interface ApprovalStateSnapshot {
  requests: ApprovalRequest[];
  intents: ExecutionIntent[];
  records: ApprovalRecord[];
  artifacts: ApprovedIntentArtifact[];
  auditEvents: Array<Record<string, unknown>>;
  resumeCallbacks: ResumeCallbackRecord[];
}

export class ApprovalStateStore {
  private readonly filePath: string | undefined;
  private loaded = false;

  constructor(options: { filePath?: string } = {}) {
    this.filePath = options.filePath;
  }

  async load(): Promise<ApprovalStateSnapshot> {
    this.loaded = true;
    if (!this.filePath) {
      return this.empty();
    }
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = approvalStateSnapshotSchema.parse(JSON.parse(raw));
      return {
        requests: parsed.requests,
        intents: parsed.intents,
        records: parsed.records,
        artifacts: parsed.artifacts,
        auditEvents: parsed.auditEvents,
        resumeCallbacks: parsed.resumeCallbacks
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return this.empty();
      }
      throw error;
    }
  }

  async save(snapshot: ApprovalStateSnapshot): Promise<void> {
    if (!this.loaded) {
      throw new Error("ApprovalStateStore.save called before load()");
    }
    if (!this.filePath) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    const parsed = approvalStateSnapshotSchema.parse({
      schemaVersion: "1.0",
      ...snapshot
    });
    const tmpPath = `${this.filePath}.tmp`;
    await writeFile(tmpPath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
    await rename(tmpPath, this.filePath);
  }

  private empty(): ApprovalStateSnapshot {
    return {
      requests: [],
      intents: [],
      records: [],
      artifacts: [],
      auditEvents: [],
      resumeCallbacks: []
    };
  }
}
