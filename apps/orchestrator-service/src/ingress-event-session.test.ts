import assert from "node:assert/strict";
import test from "node:test";

import { resolveIngressEventSessionId } from "./ingress-event-session.js";

test("uses ingress conversation id when Telegram event has no explicit session id", () => {
  assert.equal(
    resolveIngressEventSessionId({
      conversationId: "telegram-chat:222",
      turnId: "telegram-update:1001"
    }),
    "telegram-chat:222"
  );
});

test("keeps explicit session id preferred over conversation id", () => {
  assert.equal(
    resolveIngressEventSessionId({
      sessionId: "session:existing",
      conversationId: "telegram-chat:222"
    }),
    "session:existing"
  );
});
