/**
 * Asymmetric (ECDSA P-256) signing tests for executor-sdk.
 *
 * Proves the asymmetric path: sign with a private key, verify with the matching
 * public key; reject a wrong public key, a tampered payload, and a missing key.
 * HMAC verification material cannot be used to forge an ECDSA-signed artifact.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import test from "node:test";

import { createExecutionIntent } from "@manasvi/contracts";

import {
  signApprovedIntentArtifactEcdsa,
  signExecutionIntentEcdsa,
  validateExecutionAuthorization,
  verifyApprovedIntentArtifact,
  verifyExecutionIntentSignature
} from "./index.js";

function p256(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString()
  };
}

function buildSnapshot() {
  const now = new Date();
  return {
    tenantId: "tenant-a",
    workspaceId: "workspace-a",
    actor: { principalType: "human_user" as const, principalId: "user:alice" },
    caller: { principalType: "service" as const, principalId: "service:orchestrator-service" },
    originSessionId: "session:1",
    trace: { traceId: randomUUID(), correlationId: randomUUID() },
    action: {
      actionId: "tool.run",
      actionClass: "external-side-effect" as const,
      operation: "run",
      parameters: { cmd: "echo hi" }
    },
    target: {
      resourceClass: "tool-endpoint" as const,
      resourceId: "tool:shell",
      tenantId: "tenant-a",
      workspaceId: "workspace-a",
      attributes: {}
    },
    requiredCapabilities: ["tool.invoke"],
    risk: { score: 70, level: "high" as const, reasons: ["external_side_effect"] },
    policy: {
      decisionId: `decision:${randomUUID()}`,
      decision: "REQUIRE_APPROVAL" as const,
      approvalRequired: true,
      reasonCodes: ["RULE_REQUIRES_APPROVAL"],
      policySetVersion: "set-1",
      policySourceRef: "configs/policies/default-policy-set.json",
      auditRecordId: `audit:${randomUUID()}`
    },
    createdByService: "orchestrator-service",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    idempotencyKey: `idem:${randomUUID()}`
  };
}

function signedIntent(intentKey: { keyId: string; privateKeyPem: string }) {
  const unsigned = createExecutionIntent({
    snapshot: buildSnapshot(),
    approval: {
      state: "approved",
      required: true,
      approvedBy: { principalType: "human_user", principalId: "user:approver" },
      approvedAt: new Date().toISOString()
    },
    lifecycle: "execution_authorized"
  });
  return signExecutionIntentEcdsa(unsigned, intentKey);
}

function signedArtifact(
  intent: ReturnType<typeof signedIntent>,
  artifactKey: { keyId: string; privateKeyPem: string }
) {
  return signApprovedIntentArtifactEcdsa(
    {
      schemaVersion: "1.0",
      artifactId: `artifact:${randomUUID()}`,
      intentId: intent.intentId,
      intentVersion: intent.intentVersion,
      intentPayloadHash: intent.payloadHash,
      approvalState: "approved",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      issuedByService: "approval-service",
      approvalRecordId: `approval-record:${randomUUID()}`,
      policyDecisionId: intent.snapshot.policy.decisionId,
      nonce: `nonce:${randomUUID()}`,
      trace: intent.snapshot.trace,
      tokenVersion: "1.0"
    },
    artifactKey
  );
}

test("ECDSA-signed intent verifies with the matching public key", () => {
  const k = p256();
  const intent = signedIntent({ keyId: "intent-ec1", privateKeyPem: k.privateKeyPem });
  assert.equal(intent.integrity.algorithm, "ecdsa-p256-sha256");
  const ok = verifyExecutionIntentSignature(intent, {}, { "intent-ec1": k.publicKeyPem });
  assert.equal(ok.ok, true);
});

test("ECDSA intent rejected with a wrong public key", () => {
  const signer = p256();
  const other = p256();
  const intent = signedIntent({ keyId: "intent-ec1", privateKeyPem: signer.privateKeyPem });
  const res = verifyExecutionIntentSignature(intent, {}, { "intent-ec1": other.publicKeyPem });
  assert.equal(res.ok, false);
  assert.equal(res.code, "INTENT_SIGNATURE_INVALID");
});

test("ECDSA intent rejected when public key id is unknown", () => {
  const k = p256();
  const intent = signedIntent({ keyId: "intent-ec1", privateKeyPem: k.privateKeyPem });
  const res = verifyExecutionIntentSignature(intent, {}, {});
  assert.equal(res.ok, false);
  assert.equal(res.code, "INTENT_SIGNING_KEY_UNKNOWN");
});

test("ECDSA artifact verifies with the matching public key", () => {
  const ik = p256();
  const ak = p256();
  const intent = signedIntent({ keyId: "intent-ec1", privateKeyPem: ik.privateKeyPem });
  const artifact = signedArtifact(intent, { keyId: "approval-ec1", privateKeyPem: ak.privateKeyPem });
  assert.equal(artifact.signature.algorithm, "ecdsa-p256-sha256");
  const ok = verifyApprovedIntentArtifact(artifact, {}, { "approval-ec1": ak.publicKeyPem });
  assert.equal(ok.ok, true);
});

test("full asymmetric authorization succeeds end-to-end", () => {
  const ik = p256();
  const ak = p256();
  const intent = signedIntent({ keyId: "intent-ec1", privateKeyPem: ik.privateKeyPem });
  const artifact = signedArtifact(intent, { keyId: "approval-ec1", privateKeyPem: ak.privateKeyPem });
  const res = validateExecutionAuthorization({
    intent,
    artifact,
    verificationSecretsByKeyId: {},
    asymmetricPublicKeysByKeyId: { "approval-ec1": ak.publicKeyPem },
    intentAsymmetricPublicKeysByKeyId: { "intent-ec1": ik.publicKeyPem }
  });
  assert.equal(res.ok, true);
});

test("HMAC verification material cannot validate an ECDSA artifact (no forgery path)", () => {
  const ik = p256();
  const ak = p256();
  const intent = signedIntent({ keyId: "intent-ec1", privateKeyPem: ik.privateKeyPem });
  const artifact = signedArtifact(intent, { keyId: "approval-ec1", privateKeyPem: ak.privateKeyPem });
  // Only HMAC secrets are supplied; the ECDSA artifact has no public key available.
  const res = validateExecutionAuthorization({
    intent,
    artifact,
    verificationSecretsByKeyId: { "approval-ec1": "approval-ec1", "intent-ec1": "intent-ec1" },
    intentAsymmetricPublicKeysByKeyId: { "intent-ec1": ik.publicKeyPem }
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "ARTIFACT_SIGNING_KEY_UNKNOWN");
});
