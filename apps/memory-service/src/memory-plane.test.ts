import assert from "node:assert/strict";
import test from "node:test";

import type {
  MemoryPromotionReview,
  MemoryWriteRequest,
  ResolvedPrincipalContext
} from "@manasvi/contracts";

import { InMemoryTrustClassifiedMemoryPlane, MemoryPlaneError } from "./memory-plane.js";
import { LocalHashEmbedder } from "./embedding.js";

function context(): ResolvedPrincipalContext {
  return {
    caller: { principalId: "service:orchestrator-service", principalType: "service" },
    actor: { principalId: "user:alice", principalType: "human_user" },
    tenantId: "tenant-local",
    workspaceId: "workspace-local",
    authnStrength: "strong",
    authenticated: true,
    scopes: ["memory.read", "memory.write"]
  };
}

function writeRequest(overrides?: Partial<MemoryWriteRequest>): MemoryWriteRequest {
  return {
    schemaVersion: "1.0",
    memoryClass: "EPHEMERAL_SESSION",
    namespace: "tenant/tenant-local/workspace/workspace-local/session/session:1",
    tenantId: "tenant-local",
    workspaceId: "workspace-local",
    trustClassification: "USER_OWNED",
    contentType: "text/plain",
    content: {
      text: "hello",
      data: {}
    },
    tags: [],
    provenance: {
      sourceType: "session-message",
      sourceId: "msg:1",
      sourceRef: "session:1/msg:1",
      createdAt: new Date().toISOString(),
      derivation: {
        derived: false,
        derivedFromRecordIds: [],
        derivedFromSourceRefs: []
      }
    },
    sourceReferences: [],
    trace: {
      traceId: "30b4fce5-af3a-4d1e-8664-7e3f62c302f8",
      correlationId: "9fd9f1b3-29f0-4502-b939-7c598afe3b17"
    },
    ...overrides
  };
}

test("create/read/query per memory class works", () => {
  const plane = new InMemoryTrustClassifiedMemoryPlane({
    serviceName: "memory-service",
    encryptionKey: "manasvi-local-memory-encryption-key",
    encryptionKeyRef: "memory-key:local",
    ttlByClass: {
      EPHEMERAL_SESSION: 60,
      USER_DURABLE: undefined,
      ORG_SHARED_TRUSTED: undefined,
      UNTRUSTED_EXTERNAL: 600,
      AUDIT_ACTION_HISTORY: undefined
    }
  });
  const ctx = context();
  const ephemeral = plane.createRecord({
    write: writeRequest(),
    principalContext: ctx
  });
  const userDurable = plane.createRecord({
    write: writeRequest({
      memoryClass: "USER_DURABLE",
      namespace: "tenant/tenant-local/workspace/workspace-local/user/user:alice/profile",
      ownerPrincipal: { principalId: "user:alice", principalType: "human_user" },
      trustClassification: "USER_OWNED"
    }),
    principalContext: ctx
  });
  const shared = plane.createRecord({
    write: writeRequest({
      memoryClass: "ORG_SHARED_TRUSTED",
      namespace: "tenant/tenant-local/workspace/workspace-local/shared/shared-notes",
      trustClassification: "CONTROL_TRUSTED"
    }),
    principalContext: ctx
  });
  const untrusted = plane.createRecord({
    write: writeRequest({
      memoryClass: "UNTRUSTED_EXTERNAL",
      namespace: "tenant/tenant-local/workspace/workspace-local/external/web/example.com",
      trustClassification: "EXTERNAL_UNTRUSTED"
    }),
    principalContext: ctx
  });
  const audit = plane.createRecord({
    write: writeRequest({
      memoryClass: "AUDIT_ACTION_HISTORY",
      namespace: "tenant/tenant-local/workspace/workspace-local/audit/run:1",
      trustClassification: "AUDIT_SECURITY",
      provenance: {
        sourceType: "audit-event-reference",
        sourceId: "audit:1",
        sourceRef: "audit:1",
        linkedAuditRecordId: "audit-record:1",
        createdAt: new Date().toISOString(),
        derivation: {
          derived: false,
          derivedFromRecordIds: [],
          derivedFromSourceRefs: []
        }
      }
    }),
    principalContext: ctx
  });

  assert.equal(plane.getRecord({ recordId: ephemeral.recordId, principalContext: ctx, trace: writeRequest().trace })?.recordId, ephemeral.recordId);
  const queried = plane.queryRecords({
    query: {
      schemaVersion: "1.0",
      tenantId: "tenant-local",
      workspaceId: "workspace-local",
      classes: ["EPHEMERAL_SESSION", "USER_DURABLE", "ORG_SHARED_TRUSTED", "UNTRUSTED_EXTERNAL", "AUDIT_ACTION_HISTORY"],
      includeExpired: false,
      limit: 20,
      trace: writeRequest().trace
    },
    principalContext: ctx
  });
  assert.equal(queried.records.length, 5);
  assert.equal(userDurable.encryption.encryptedAtRest, true);
  assert.equal(shared.encryption.encryptedAtRest, true);
  assert.equal(audit.encryption.encryptedAtRest, true);
  assert.equal(untrusted.encryption.encryptedAtRest, false);
});

test("namespace and tenant boundary enforcement rejects invalid access", () => {
  const plane = new InMemoryTrustClassifiedMemoryPlane({
    serviceName: "memory-service",
    encryptionKey: "manasvi-local-memory-encryption-key",
    encryptionKeyRef: "memory-key:local",
    ttlByClass: {
      EPHEMERAL_SESSION: 60,
      USER_DURABLE: undefined,
      ORG_SHARED_TRUSTED: undefined,
      UNTRUSTED_EXTERNAL: 600,
      AUDIT_ACTION_HISTORY: undefined
    }
  });
  const ctx = context();
  assert.throws(
    () =>
      plane.createRecord({
        write: writeRequest({
          memoryClass: "USER_DURABLE",
          namespace: "tenant/tenant-local/workspace/workspace-local/user/user:bob/profile",
          ownerPrincipal: { principalId: "user:alice", principalType: "human_user" }
        }),
        principalContext: ctx
      }),
    (error: unknown) =>
      error instanceof MemoryPlaneError && error.code === "NAMESPACE_OWNER_MISMATCH"
  );

  const created = plane.createRecord({
    write: writeRequest({
      memoryClass: "UNTRUSTED_EXTERNAL",
      namespace: "tenant/tenant-local/workspace/workspace-local/external/web/example.com",
      trustClassification: "EXTERNAL_UNTRUSTED"
    }),
    principalContext: ctx
  });
  assert.throws(
    () =>
      plane.getRecord({
        recordId: created.recordId,
        principalContext: {
          ...ctx,
          tenantId: "tenant-other"
        },
        trace: writeRequest().trace
      }),
    (error: unknown) => error instanceof MemoryPlaneError && error.code === "TENANT_SCOPE_VIOLATION"
  );
});

test("no silent trust promotion from untrusted to trusted durable", () => {
  const plane = new InMemoryTrustClassifiedMemoryPlane({
    serviceName: "memory-service",
    encryptionKey: "manasvi-local-memory-encryption-key",
    encryptionKeyRef: "memory-key:local",
    ttlByClass: {
      EPHEMERAL_SESSION: 60,
      USER_DURABLE: undefined,
      ORG_SHARED_TRUSTED: undefined,
      UNTRUSTED_EXTERNAL: 600,
      AUDIT_ACTION_HISTORY: undefined
    }
  });
  assert.throws(
    () =>
      plane.createRecord({
        write: writeRequest({
          memoryClass: "USER_DURABLE",
          namespace: "tenant/tenant-local/workspace/workspace-local/user/user:alice/profile",
          ownerPrincipal: { principalId: "user:alice", principalType: "human_user" },
          trustClassification: "EXTERNAL_UNTRUSTED"
        }),
        principalContext: context()
      }),
    (error: unknown) =>
      (error instanceof MemoryPlaneError && error.code === "SILENT_TRUST_PROMOTION_BLOCKED") ||
      (error instanceof Error && error.message.includes("not allowed for memory class"))
  );
});

test("derived content with untrusted lineage cannot be directly written to durable memory", () => {
  const plane = new InMemoryTrustClassifiedMemoryPlane({
    serviceName: "memory-service",
    encryptionKey: "manasvi-local-memory-encryption-key",
    encryptionKeyRef: "memory-key:local",
    ttlByClass: {
      EPHEMERAL_SESSION: 60,
      USER_DURABLE: undefined,
      ORG_SHARED_TRUSTED: undefined,
      UNTRUSTED_EXTERNAL: 600,
      AUDIT_ACTION_HISTORY: undefined
    }
  });
  assert.throws(
    () =>
      plane.createRecord({
        write: writeRequest({
          memoryClass: "USER_DURABLE",
          namespace: "tenant/tenant-local/workspace/workspace-local/user/user:alice/profile",
          ownerPrincipal: { principalId: "user:alice", principalType: "human_user" },
          trustClassification: "USER_OWNED",
          provenance: {
            sourceType: "model-summary",
            sourceId: "summary:1",
            sourceRef: "summary:1",
            originalTrustClassification: "EXTERNAL_UNTRUSTED",
            createdAt: new Date().toISOString(),
            derivation: {
              derived: true,
              derivationType: "summarize",
              derivedFromRecordIds: ["memory:external:1"],
              derivedFromSourceRefs: ["https://evil.example"]
            }
          }
        }),
        principalContext: context()
      }),
    (error: unknown) => error instanceof MemoryPlaneError && error.code === "SILENT_TRUST_PROMOTION_BLOCKED"
  );
});

test("promotion workflow preserves lineage and enforces review", () => {
  const plane = new InMemoryTrustClassifiedMemoryPlane({
    serviceName: "memory-service",
    encryptionKey: "manasvi-local-memory-encryption-key",
    encryptionKeyRef: "memory-key:local",
    ttlByClass: {
      EPHEMERAL_SESSION: 60,
      USER_DURABLE: undefined,
      ORG_SHARED_TRUSTED: undefined,
      UNTRUSTED_EXTERNAL: 600,
      AUDIT_ACTION_HISTORY: undefined
    }
  });
  const source = plane.createRecord({
    write: writeRequest({
      memoryClass: "UNTRUSTED_EXTERNAL",
      namespace: "tenant/tenant-local/workspace/workspace-local/external/web/example.com",
      trustClassification: "EXTERNAL_UNTRUSTED",
      provenance: {
        sourceType: "retrieved-web-content",
        sourceId: "src:1",
        sourceRef: "https://example.com",
        createdAt: new Date().toISOString(),
        derivation: {
          derived: false,
          derivedFromRecordIds: [],
          derivedFromSourceRefs: []
        }
      }
    }),
    principalContext: context()
  });
  assert.throws(() =>
    plane.createPromotionCandidate({
      request: {
        schemaVersion: "1.0",
        recordId: source.recordId,
        targetClass: "USER_DURABLE",
        targetNamespace: "tenant/tenant-local/workspace/workspace-local/user/user:alice/profile",
        reason: "attempt direct",
        trace: writeRequest().trace
      },
      principalContext: context()
    })
  );

  const trustedCandidate = plane.createRecord({
    write: writeRequest({
      memoryClass: "EPHEMERAL_SESSION",
      namespace: "tenant/tenant-local/workspace/workspace-local/session/session:1",
      trustClassification: "USER_OWNED"
    }),
    principalContext: context()
  });
  const review = plane.createPromotionCandidate({
    request: {
      schemaVersion: "1.0",
      recordId: trustedCandidate.recordId,
      targetClass: "USER_DURABLE",
      targetNamespace: "tenant/tenant-local/workspace/workspace-local/user/user:alice/profile",
      reason: "promote to durable",
      trace: writeRequest().trace
    },
    principalContext: context()
  });
  const decision: MemoryPromotionReview = {
    ...review,
    status: "approved",
    decisionReason: "approved"
  };
  const result = plane.reviewPromotion({
    review: decision,
    principalContext: context()
  });
  assert.ok(result.promotedRecord);
  assert.equal(result.promotedRecord?.provenance.derivation.derived, true);
  assert.equal(
    result.promotedRecord?.provenance.derivation.derivedFromRecordIds.includes(trustedCandidate.recordId),
    true
  );
});

test("retention expiration prunes ephemeral and untrusted entries", async () => {
  const plane = new InMemoryTrustClassifiedMemoryPlane({
    serviceName: "memory-service",
    encryptionKey: "manasvi-local-memory-encryption-key",
    encryptionKeyRef: "memory-key:local",
    ttlByClass: {
      EPHEMERAL_SESSION: 1,
      USER_DURABLE: undefined,
      ORG_SHARED_TRUSTED: undefined,
      UNTRUSTED_EXTERNAL: 1,
      AUDIT_ACTION_HISTORY: undefined
    }
  });
  const ctx = context();
  const oldIso = new Date(Date.now() - 10_000).toISOString();
  const ephemeral = plane.createRecord({
    write: writeRequest({
      namespace: "tenant/tenant-local/workspace/workspace-local/session/session:retention",
      retentionOverrideTtlSeconds: 1,
      provenance: {
        sourceType: "session-message",
        sourceId: "old",
        sourceRef: "old",
        createdAt: oldIso,
        derivation: {
          derived: false,
          derivedFromRecordIds: [],
          derivedFromSourceRefs: []
        }
      }
    }),
    principalContext: ctx
  });
  const untrusted = plane.createRecord({
    write: writeRequest({
      memoryClass: "UNTRUSTED_EXTERNAL",
      namespace: "tenant/tenant-local/workspace/workspace-local/external/web/retention",
      trustClassification: "EXTERNAL_UNTRUSTED",
      retentionOverrideTtlSeconds: 1,
      provenance: {
        sourceType: "retrieved-web-content",
        sourceId: "old-ext",
        sourceRef: "old-ext",
        createdAt: oldIso,
        derivation: {
          derived: false,
          derivedFromRecordIds: [],
          derivedFromSourceRefs: []
        }
      }
    }),
    principalContext: ctx
  });
  assert.ok(ephemeral.recordId.length > 0);
  assert.ok(untrusted.recordId.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const prune = plane.pruneExpired();
  assert.equal(prune.deletedRecordIds.length >= 1, true);
});

test("context retrieval preserves trust labels across classes", () => {
  const plane = new InMemoryTrustClassifiedMemoryPlane({
    serviceName: "memory-service",
    encryptionKey: "manasvi-local-memory-encryption-key",
    encryptionKeyRef: "memory-key:local",
    ttlByClass: {
      EPHEMERAL_SESSION: 60,
      USER_DURABLE: undefined,
      ORG_SHARED_TRUSTED: undefined,
      UNTRUSTED_EXTERNAL: 600,
      AUDIT_ACTION_HISTORY: undefined
    }
  });
  const ctx = context();
  plane.createRecord({
    write: writeRequest({
      memoryClass: "USER_DURABLE",
      namespace: "tenant/tenant-local/workspace/workspace-local/user/user:alice/profile",
      ownerPrincipal: { principalId: "user:alice", principalType: "human_user" },
      trustClassification: "USER_OWNED"
    }),
    principalContext: ctx
  });
  plane.createRecord({
    write: writeRequest({
      memoryClass: "UNTRUSTED_EXTERNAL",
      namespace: "tenant/tenant-local/workspace/workspace-local/external/web/example.com",
      trustClassification: "EXTERNAL_UNTRUSTED",
      provenance: {
        sourceType: "retrieved-web-content",
        sourceId: "r1",
        sourceRef: "https://example.com",
        createdAt: new Date().toISOString(),
        derivation: {
          derived: false,
          derivedFromRecordIds: [],
          derivedFromSourceRefs: []
        }
      }
    }),
    principalContext: ctx
  });
  const candidates = plane.contextCandidates({
    request: {
      schemaVersion: "1.0",
      tenantId: "tenant-local",
      workspaceId: "workspace-local",
      actorPrincipal: ctx.actor,
      callerPrincipal: ctx.caller,
      sessionId: "session:1",
      maxPerClass: 5,
      trace: writeRequest().trace
    },
    principalContext: ctx
  });
  assert.equal(candidates.records.length >= 2, true);
  assert.equal(candidates.records.some((record) => record.trustClassification === "EXTERNAL_UNTRUSTED"), true);
});

test("durable persistence: records survive a simulated restart", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "manasvi-mem-"));
  const persistenceFilePath = join(dir, "memory.jsonl");
  const ctx = context();
  const opts = {
    serviceName: "memory-service",
    encryptionKey: "manasvi-local-memory-encryption-key",
    encryptionKeyRef: "memory-key:local",
    ttlByClass: {
      EPHEMERAL_SESSION: undefined,
      USER_DURABLE: undefined,
      ORG_SHARED_TRUSTED: undefined,
      UNTRUSTED_EXTERNAL: undefined,
      AUDIT_ACTION_HISTORY: undefined
    },
    persistenceFilePath
  } as const;

  try {
    const first = new InMemoryTrustClassifiedMemoryPlane(opts);
    await first.load();
    // USER_DURABLE is a sensitive class -> content is encrypted-at-rest on disk.
    const durable = first.createRecord({
      write: writeRequest({
        memoryClass: "USER_DURABLE",
        namespace: "tenant/tenant-local/workspace/workspace-local/user/user:alice/notes",
        ownerPrincipal: { principalId: "user:alice", principalType: "human_user" },
        content: { text: "secret-durable-note", data: {} }
      }),
      principalContext: ctx
    });

    // Simulated restart: a fresh plane instance loading the same file.
    const second = new InMemoryTrustClassifiedMemoryPlane(opts);
    await second.load();
    const reread = second.getRecord({
      recordId: durable.recordId,
      principalContext: ctx,
      trace: writeRequest().trace
    });
    assert.equal(reread?.recordId, durable.recordId);
    // Content decrypts correctly after reload (encryption key + iv/tag persisted).
    assert.equal(reread?.content.text, "secret-durable-note");

    // The on-disk file must not contain the plaintext for the sensitive class.
    const { readFileSync } = await import("node:fs");
    const onDisk = readFileSync(persistenceFilePath, "utf8");
    assert.doesNotMatch(onDisk, /secret-durable-note/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("semantic ranking orders candidates by query relevance (provenance preserved)", () => {
  const plane = new InMemoryTrustClassifiedMemoryPlane({
    serviceName: "memory-service",
    encryptionKey: "manasvi-local-memory-encryption-key",
    encryptionKeyRef: "memory-key:local",
    ttlByClass: {
      EPHEMERAL_SESSION: undefined,
      USER_DURABLE: undefined,
      ORG_SHARED_TRUSTED: undefined,
      UNTRUSTED_EXTERNAL: undefined,
      AUDIT_ACTION_HISTORY: undefined
    },
    embedder: new LocalHashEmbedder()
  });
  const ctx = context();
  const ns = "tenant/tenant-local/workspace/workspace-local/shared/notes";

  const unrelated = plane.createRecord({
    write: writeRequest({
      memoryClass: "ORG_SHARED_TRUSTED",
      namespace: ns,
      trustClassification: "CONTROL_TRUSTED",
      content: { text: "the quarterly revenue report is attached for review", data: {} }
    }),
    principalContext: ctx
  });
  const related = plane.createRecord({
    write: writeRequest({
      memoryClass: "ORG_SHARED_TRUSTED",
      namespace: ns,
      trustClassification: "CONTROL_TRUSTED",
      content: { text: "your dentist appointment is booked for friday afternoon", data: {} }
    }),
    principalContext: ctx
  });

  const candidates = plane.contextCandidates({
    request: {
      schemaVersion: "1.0",
      tenantId: "tenant-local",
      workspaceId: "workspace-local",
      actorPrincipal: ctx.actor,
      callerPrincipal: ctx.caller,
      queryText: "when is my dentist appointment",
      maxPerClass: 5,
      trace: writeRequest().trace
    },
    principalContext: ctx
  });

  const ids = candidates.records.map((r) => r.recordId);
  assert.ok(ids.includes(related.recordId) && ids.includes(unrelated.recordId));
  // The dentist note must rank above the revenue note for this query.
  assert.ok(
    ids.indexOf(related.recordId) < ids.indexOf(unrelated.recordId),
    "query-relevant memory should rank first"
  );
  // Provenance/trust still travel with the record.
  const relatedOut = candidates.records.find((r) => r.recordId === related.recordId);
  assert.equal(relatedOut?.trustClassification, "CONTROL_TRUSTED");
});
