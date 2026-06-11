import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DurableConsumedSet } from "./index.js";

async function tmpFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "manasvi-durable-"));
  return join(dir, "consumed.jsonl");
}

test("in-memory set records and reports consumption", async () => {
  const set = new DurableConsumedSet();
  await set.load();
  assert.equal(set.has("a"), false);
  await set.add("a", 60);
  assert.equal(set.has("a"), true);
});

test("add before load throws (fail-loud on misuse)", async () => {
  const set = new DurableConsumedSet();
  await assert.rejects(() => set.add("a", 60), /before load/);
});

test("consumption survives a simulated restart", async () => {
  const filePath = await tmpFile();
  try {
    const first = new DurableConsumedSet({ filePath });
    await first.load();
    await first.add("artifact:1", 900);
    await first.add("nonce:1", 900);

    // New instance = process restart.
    const second = new DurableConsumedSet({ filePath });
    await second.load();
    assert.equal(second.has("artifact:1"), true);
    assert.equal(second.has("nonce:1"), true);
    assert.equal(second.has("never-seen"), false);
  } finally {
    await rm(filePath, { force: true });
  }
});

test("expired entries are not replayable after restart", async () => {
  const filePath = await tmpFile();
  try {
    let clock = 1_000_000;
    const first = new DurableConsumedSet({ filePath, now: () => clock });
    await first.load();
    await first.add("short", 10); // expires at +10s

    clock += 11_000; // advance past TTL

    const second = new DurableConsumedSet({ filePath, now: () => clock });
    await second.load();
    // Expired entry must be dropped (it can no longer block a legitimate retry,
    // and the underlying artifact signature/expiry checks already reject it).
    assert.equal(second.has("short"), false);
  } finally {
    await rm(filePath, { force: true });
  }
});

test("compaction keeps only live entries on load", async () => {
  const filePath = await tmpFile();
  try {
    let clock = 1_000_000;
    const first = new DurableConsumedSet({ filePath, now: () => clock });
    await first.load();
    await first.add("live", 1000);
    await first.add("dead", 5);

    clock += 10_000; // "dead" expires

    const second = new DurableConsumedSet({ filePath, now: () => clock });
    await second.load(); // triggers compaction
    const contents = await readFile(filePath, "utf8");
    assert.match(contents, /live/);
    assert.doesNotMatch(contents, /dead/);
  } finally {
    await rm(filePath, { force: true });
  }
});
