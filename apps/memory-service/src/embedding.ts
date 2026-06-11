/**
 * Embeddings for semantic memory retrieval.
 *
 * The default embedder is local and deterministic (no network, no model call):
 * it hashes tokens into a fixed-size vector. Shared words produce higher cosine
 * similarity, which is enough to rank related memories above unrelated ones and
 * is fully testable offline. A model-backed embedder (OpenAI/Ollama) can be
 * added behind the same `Embedder` interface later without touching call sites.
 *
 * Ranking only — embeddings never change a record's trust class, namespace, or
 * promotion eligibility.
 */
import { createHash } from "node:crypto";

import type { MemoryRecord } from "@manasvi/contracts";

export interface Embedder {
  readonly dimensions: number;
  embed(text: string): number[];
}

/** Extract embeddable text from a memory record's content. */
export function recordText(content: MemoryRecord["content"]): string {
  if (typeof content.text === "string" && content.text.trim().length > 0) {
    return content.text;
  }
  try {
    return JSON.stringify(content.data ?? {});
  } catch {
    return "";
  }
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
}

export class LocalHashEmbedder implements Embedder {
  readonly dimensions: number;

  constructor(dimensions = 256) {
    this.dimensions = dimensions;
  }

  embed(text: string): number[] {
    const vector = new Array<number>(this.dimensions).fill(0);
    for (const token of tokenize(text)) {
      const digest = createHash("sha256").update(token).digest();
      const index = digest.readUInt32BE(0) % this.dimensions;
      // Sign from a second byte so different tokens can cancel, not just add.
      const sign = (digest[4]! & 1) === 0 ? 1 : -1;
      vector[index]! += sign;
    }
    return l2normalize(vector);
  }
}

function l2normalize(vector: number[]): number[] {
  let sumSquares = 0;
  for (const value of vector) sumSquares += value * value;
  const magnitude = Math.sqrt(sumSquares);
  if (magnitude === 0) return vector;
  return vector.map((value) => value / magnitude);
}

/** Cosine similarity of two equal-length vectors (already L2-normalized → dot product). */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot;
}
