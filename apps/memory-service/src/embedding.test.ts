import assert from "node:assert/strict";
import test from "node:test";

import { LocalHashEmbedder, cosineSimilarity, recordText } from "./embedding.js";

test("embedder is deterministic and normalized", () => {
  const e = new LocalHashEmbedder(128);
  const a = e.embed("schedule a meeting tomorrow");
  const b = e.embed("schedule a meeting tomorrow");
  assert.deepEqual(a, b);
  // L2-normalized => self-similarity is ~1.
  assert.ok(Math.abs(cosineSimilarity(a, a) - 1) < 1e-9);
});

test("related text is more similar than unrelated text", () => {
  const e = new LocalHashEmbedder();
  const query = e.embed("when is my dentist appointment");
  const related = e.embed("your dentist appointment is on friday");
  const unrelated = e.embed("the quarterly revenue report is attached");
  assert.ok(
    cosineSimilarity(query, related) > cosineSimilarity(query, unrelated),
    "related memory should score higher than unrelated"
  );
});

test("recordText prefers text, falls back to data", () => {
  assert.equal(recordText({ text: "hello", data: {} }), "hello");
  assert.match(recordText({ data: { a: 1 } }), /"a":1/);
});

test("empty vectors have zero similarity, mismatched lengths are safe", () => {
  const e = new LocalHashEmbedder(64);
  const v = e.embed("anything");
  assert.equal(cosineSimilarity(v, []), 0);
});
