import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { agentRunRecordSchema, type AgentRunRecord } from "@manasvi/contracts";
import { z } from "zod";

export const durableAgentRunStatusSchema = z.enum(["awaiting_approval", "completed", "failed", "halted_denied"]);
export type DurableAgentRunStatus = z.infer<typeof durableAgentRunStatusSchema>;

export const durableAgentRunRecordSchema = z.object({
  schemaVersion: z.literal("1.0"),
  runId: z.string().min(1),
  status: durableAgentRunStatusSchema,
  conversationKey: z.string().min(1).optional(),
  approvalRequestId: z.string().min(1).optional(),
  pendingIntentId: z.string().min(1).optional(),
  run: agentRunRecordSchema,
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true })
});
export type DurableAgentRunRecord = z.infer<typeof durableAgentRunRecordSchema>;

export interface DurableAgentRunStoreOptions {
  filePath?: string;
}

export class DurableAgentRunStore {
  private readonly recordsByRunId = new Map<string, DurableAgentRunRecord>();
  private readonly filePath: string | undefined;
  private loaded = false;

  constructor(options: DurableAgentRunStoreOptions = {}) {
    this.filePath = options.filePath;
  }

  async load(): Promise<void> {
    this.loaded = true;
    if (!this.filePath) return;
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = durableAgentRunRecordSchema.parse(JSON.parse(trimmed));
        this.recordsByRunId.set(parsed.runId, parsed);
      } catch {
        // Tolerate malformed/torn lines; later writes compact the file.
      }
    }
    await this.compact();
  }

  getByRunId(runId: string): DurableAgentRunRecord | undefined {
    return this.recordsByRunId.get(runId);
  }

  getByApprovalRequestId(approvalRequestId: string): DurableAgentRunRecord | undefined {
    return Array.from(this.recordsByRunId.values()).find(
      (record) => record.approvalRequestId === approvalRequestId
    );
  }

  getAwaitingByConversationKey(conversationKey: string): DurableAgentRunRecord | undefined {
    return Array.from(this.recordsByRunId.values())
      .filter((record) => record.status === "awaiting_approval" && record.conversationKey === conversationKey)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
  }

  async upsert(record: Omit<DurableAgentRunRecord, "schemaVersion">): Promise<DurableAgentRunRecord> {
    if (!this.loaded) {
      throw new Error("DurableAgentRunStore.upsert called before load()");
    }
    const parsed = durableAgentRunRecordSchema.parse({
      schemaVersion: "1.0",
      ...record
    });
    this.recordsByRunId.set(parsed.runId, parsed);
    await this.persist();
    return parsed;
  }

  async persistRun(input: {
    run: AgentRunRecord;
    status: DurableAgentRunStatus;
    conversationKey?: string;
    approvalRequestId?: string;
    pendingIntentId?: string;
  }): Promise<DurableAgentRunRecord> {
    const now = new Date().toISOString();
    const existing = this.recordsByRunId.get(input.run.runId);
    return this.upsert({
      runId: input.run.runId,
      status: input.status,
      ...(input.conversationKey ? { conversationKey: input.conversationKey } : existing?.conversationKey ? { conversationKey: existing.conversationKey } : {}),
      ...(input.approvalRequestId ? { approvalRequestId: input.approvalRequestId } : existing?.approvalRequestId ? { approvalRequestId: existing.approvalRequestId } : {}),
      ...(input.pendingIntentId ? { pendingIntentId: input.pendingIntentId } : existing?.pendingIntentId ? { pendingIntentId: existing.pendingIntentId } : {}),
      run: input.run,
      createdAt: existing?.createdAt ?? input.run.createdAt,
      updatedAt: now
    });
  }

  private async persist(): Promise<void> {
    if (!this.filePath) return;
    await this.ensureDir();
    await this.compact();
  }

  private async ensureDir(): Promise<void> {
    if (!this.filePath) return;
    await mkdir(dirname(this.filePath), { recursive: true });
  }

  private async compact(): Promise<void> {
    if (!this.filePath) return;
    await this.ensureDir();
    const lines = Array.from(this.recordsByRunId.values()).map((record) => JSON.stringify(record));
    const tmpPath = `${this.filePath}.tmp`;
    await writeFile(tmpPath, lines.length > 0 ? `${lines.join("\n")}\n` : "", "utf8");
    await rename(tmpPath, this.filePath);
  }
}
