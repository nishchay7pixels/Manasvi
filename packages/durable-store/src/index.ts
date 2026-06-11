/**
 * @manasvi/durable-store
 *
 * Minimal, dependency-free durable storage primitives for Manasvi.
 *
 * The first primitive is `DurableConsumedSet`: a set of one-time keys with
 * per-key TTL that survives process restarts. It backs replay/idempotency
 * protection (consumed approval artifact ids, artifact nonces, idempotency
 * keys, and dispatch nonces) so a coordinated restart can no longer reopen a
 * replay window (SF-004).
 *
 * Storage format: append-only JSONL. Each line is `{"k":<key>,"e":<expiresAtMs>}`.
 * Appends are awaited before the caller proceeds, preserving the "record as
 * consumed before acting" ordering guarantee. The file is compacted (live
 * entries only) on load and once the append count crosses a threshold.
 *
 * This is intentionally a local-file backend suitable for single-instance
 * deployments and durable local development. A Redis/SQL-backed implementation
 * of the same `ReadonlyConsumedSet` / `ConsumedSet` interface can be added for
 * multi-instance deployments without changing call sites.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Read side used by verification code (e.g. executor-sdk). */
export interface ReadonlyConsumedSet {
  has(key: string): boolean;
}

/** Full read/write side used by services that record consumption. */
export interface ConsumedSet extends ReadonlyConsumedSet {
  add(key: string, ttlSeconds: number): Promise<void>;
}

export interface DurableConsumedSetOptions {
  /** File path for durable persistence. If omitted, the set is in-memory only. */
  filePath?: string;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Append count after which the backing file is compacted. Default 1000. */
  compactionThreshold?: number;
}

interface ParsedEntry {
  k: string;
  e: number;
}

export class DurableConsumedSet implements ConsumedSet {
  private readonly entries = new Map<string, number>(); // key -> expiresAtMs
  private readonly filePath: string | undefined;
  private readonly now: () => number;
  private readonly compactionThreshold: number;
  private appendsSinceCompaction = 0;
  private loaded = false;

  constructor(options: DurableConsumedSetOptions = {}) {
    this.filePath = options.filePath ?? undefined;
    this.now = options.now ?? (() => Date.now());
    this.compactionThreshold = options.compactionThreshold ?? 1000;
  }

  /**
   * Load existing entries from disk, dropping any that have expired. Must be
   * awaited at service startup before requests are accepted. Safe to call when
   * no file is configured (no-op) or the file does not yet exist.
   */
  async load(): Promise<void> {
    this.loaded = true;
    if (!this.filePath) {
      return;
    }
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return; // first run
      }
      throw error;
    }
    const now = this.now();
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: ParsedEntry;
      try {
        parsed = JSON.parse(trimmed) as ParsedEntry;
      } catch {
        continue; // tolerate a torn final line from a crash mid-append
      }
      if (typeof parsed.k !== "string" || typeof parsed.e !== "number") continue;
      if (parsed.e > now) {
        this.entries.set(parsed.k, parsed.e);
      }
    }
    // Rewrite the file with only the live entries to bound its size.
    await this.compact();
  }

  has(key: string): boolean {
    const expiresAt = this.entries.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  async add(key: string, ttlSeconds: number): Promise<void> {
    if (!this.loaded) {
      throw new Error("DurableConsumedSet.add called before load()");
    }
    const expiresAt = this.now() + Math.max(1, Math.floor(ttlSeconds)) * 1000;
    this.entries.set(key, expiresAt);
    if (!this.filePath) {
      return;
    }
    await this.ensureDir();
    await appendFile(this.filePath, JSON.stringify({ k: key, e: expiresAt }) + "\n", "utf8");
    this.appendsSinceCompaction += 1;
    if (this.appendsSinceCompaction >= this.compactionThreshold) {
      await this.compact();
    }
  }

  /** Drop expired entries from memory. Returns the number removed. */
  prune(): number {
    const now = this.now();
    let removed = 0;
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt <= now) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** Number of currently-live (non-expired) entries. */
  get size(): number {
    this.prune();
    return this.entries.size;
  }

  private async ensureDir(): Promise<void> {
    if (!this.filePath) return;
    await mkdir(dirname(this.filePath), { recursive: true });
  }

  /** Atomically rewrite the backing file with only the live entries. */
  private async compact(): Promise<void> {
    if (!this.filePath) return;
    this.prune();
    await this.ensureDir();
    const lines: string[] = [];
    for (const [key, expiresAt] of this.entries) {
      lines.push(JSON.stringify({ k: key, e: expiresAt }));
    }
    const tmpPath = `${this.filePath}.tmp`;
    await writeFile(tmpPath, lines.length > 0 ? lines.join("\n") + "\n" : "", "utf8");
    await rename(tmpPath, this.filePath);
    this.appendsSinceCompaction = 0;
  }
}

/**
 * Build a consumed set. Pass a `filePath` for durable persistence, or omit it
 * for an in-memory set (tests / ephemeral local runs). The returned set must be
 * `load()`ed before use.
 */
export function createConsumedSet(options: DurableConsumedSetOptions = {}): DurableConsumedSet {
  return new DurableConsumedSet(options);
}
