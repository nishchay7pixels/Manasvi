import { createHmac, randomUUID, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";

import {
  approvedIntentArtifactSchema,
  approvalRecordSchema,
  computeExecutionIntentPayloadHash,
  executionIntentSchema,
  type ApprovalRecord,
  type ApprovedIntentArtifact,
  type ExecutionIntent,
  type IntentRiskLevel
} from "@manasvi/contracts";

export type ExecutionRisk = IntentRiskLevel;

export interface IntentValidationResult {
  ok: boolean;
  code?: string;
  message?: string;
}

export type SignatureAlgorithm = "hmac-sha256" | "ecdsa-p256-sha256";

/**
 * Asymmetric signing (H6): the orchestrator/approval-service sign with a private
 * key; verifiers (execution-manager, node-agent) hold only the public key. This
 * removes the shared-secret requirement of HMAC, where every verifier could also
 * forge. Provided additively — HMAC remains the default and is unchanged.
 *
 * Map keyId -> PEM public key (SPKI) for verification, or PEM private key (PKCS8)
 * for signing.
 */
export type AsymmetricKeyMap = Record<string, string>;

function ecdsaSign(payload: string, privateKeyPem: string): string {
  return cryptoSign("sha256", Buffer.from(payload, "utf8"), privateKeyPem).toString("base64");
}

function ecdsaVerify(payload: string, signatureB64: string, publicKeyPem: string): boolean {
  try {
    return cryptoVerify(
      "sha256",
      Buffer.from(payload, "utf8"),
      publicKeyPem,
      Buffer.from(signatureB64, "base64")
    );
  } catch {
    return false;
  }
}

function intentSigningPayload(input: {
  intentId: string;
  intentVersion: string;
  payloadHash: string;
  expiresAt: string;
  idempotencyKey: string;
  traceId: string;
  tokenVersion: string;
}): string {
  return [
    input.intentId,
    input.intentVersion,
    input.payloadHash,
    input.expiresAt,
    input.idempotencyKey,
    input.traceId,
    input.tokenVersion
  ].join("|");
}

function artifactSigningPayload(input: {
  intentId: string;
  intentPayloadHash: string;
  expiresAt: string;
  approvalState: "approved" | "not_required";
  policyDecisionId: string;
  nonce: string;
  tokenVersion: string;
}): string {
  return [
    input.intentId,
    input.intentPayloadHash,
    input.expiresAt,
    input.approvalState,
    input.policyDecisionId,
    input.nonce,
    input.tokenVersion
  ].join("|");
}

export function signApprovedIntentArtifact(
  artifactWithoutSignature: Omit<ApprovedIntentArtifact, "signature">,
  signing: { keyId: string; secret: string }
): ApprovedIntentArtifact {
  const payload = artifactSigningPayload({
    intentId: artifactWithoutSignature.intentId,
    intentPayloadHash: artifactWithoutSignature.intentPayloadHash,
    expiresAt: artifactWithoutSignature.expiresAt,
    approvalState: artifactWithoutSignature.approvalState,
    policyDecisionId: artifactWithoutSignature.policyDecisionId,
    nonce: artifactWithoutSignature.nonce,
    tokenVersion: artifactWithoutSignature.tokenVersion
  });
  const signature = createHmac("sha256", signing.secret).update(payload, "utf8").digest("hex");
  return approvedIntentArtifactSchema.parse({
    ...artifactWithoutSignature,
    signature: {
      algorithm: "hmac-sha256",
      keyId: signing.keyId,
      value: signature
    }
  });
}

/** Sign an approved artifact with an ECDSA P-256 private key (PKCS8 PEM). */
export function signApprovedIntentArtifactEcdsa(
  artifactWithoutSignature: Omit<ApprovedIntentArtifact, "signature">,
  signing: { keyId: string; privateKeyPem: string }
): ApprovedIntentArtifact {
  const payload = artifactSigningPayload({
    intentId: artifactWithoutSignature.intentId,
    intentPayloadHash: artifactWithoutSignature.intentPayloadHash,
    expiresAt: artifactWithoutSignature.expiresAt,
    approvalState: artifactWithoutSignature.approvalState,
    policyDecisionId: artifactWithoutSignature.policyDecisionId,
    nonce: artifactWithoutSignature.nonce,
    tokenVersion: artifactWithoutSignature.tokenVersion
  });
  return approvedIntentArtifactSchema.parse({
    ...artifactWithoutSignature,
    signature: {
      algorithm: "ecdsa-p256-sha256",
      keyId: signing.keyId,
      value: ecdsaSign(payload, signing.privateKeyPem)
    }
  });
}

/** Sign an execution intent with an ECDSA P-256 private key (PKCS8 PEM). */
export function signExecutionIntentEcdsa(
  intent: Omit<ExecutionIntent, "integrity">,
  signing: { keyId: string; privateKeyPem: string; signedAt?: string }
): ExecutionIntent {
  const signedAt = signing.signedAt ?? new Date().toISOString();
  const payload = intentSigningPayload({
    intentId: intent.intentId,
    intentVersion: intent.intentVersion,
    payloadHash: intent.payloadHash,
    expiresAt: intent.snapshot.expiresAt,
    idempotencyKey: intent.snapshot.idempotencyKey,
    traceId: intent.snapshot.trace.traceId,
    tokenVersion: "1.0"
  });
  return executionIntentSchema.parse({
    ...intent,
    integrity: {
      algorithm: "ecdsa-p256-sha256",
      keyId: signing.keyId,
      value: ecdsaSign(payload, signing.privateKeyPem),
      signedAt,
      tokenVersion: "1.0"
    }
  });
}

export function signExecutionIntent(
  intent: Omit<ExecutionIntent, "integrity">,
  signing: { keyId: string; secret: string; signedAt?: string }
): ExecutionIntent {
  const signedAt = signing.signedAt ?? new Date().toISOString();
  const payload = intentSigningPayload({
    intentId: intent.intentId,
    intentVersion: intent.intentVersion,
    payloadHash: intent.payloadHash,
    expiresAt: intent.snapshot.expiresAt,
    idempotencyKey: intent.snapshot.idempotencyKey,
    traceId: intent.snapshot.trace.traceId,
    tokenVersion: "1.0"
  });
  const signature = createHmac("sha256", signing.secret).update(payload, "utf8").digest("hex");
  return executionIntentSchema.parse({
    ...intent,
    integrity: {
      algorithm: "hmac-sha256",
      keyId: signing.keyId,
      value: signature,
      signedAt,
      tokenVersion: "1.0"
    }
  });
}

export function verifyExecutionIntentSignature(
  intent: ExecutionIntent,
  verificationSecretsByKeyId: Record<string, string>,
  asymmetricPublicKeysByKeyId?: AsymmetricKeyMap
): IntentValidationResult {
  const keyId = intent.integrity.keyId;
  const payload = intentSigningPayload({
    intentId: intent.intentId,
    intentVersion: intent.intentVersion,
    payloadHash: intent.payloadHash,
    expiresAt: intent.snapshot.expiresAt,
    idempotencyKey: intent.snapshot.idempotencyKey,
    traceId: intent.snapshot.trace.traceId,
    tokenVersion: intent.integrity.tokenVersion
  });
  if (intent.integrity.algorithm === "ecdsa-p256-sha256") {
    const publicKey = asymmetricPublicKeysByKeyId?.[keyId];
    if (!publicKey) {
      return { ok: false, code: "INTENT_SIGNING_KEY_UNKNOWN", message: `Unknown intent signing key id ${keyId}` };
    }
    if (!ecdsaVerify(payload, intent.integrity.value, publicKey)) {
      return { ok: false, code: "INTENT_SIGNATURE_INVALID", message: "Intent signature verification failed" };
    }
    return { ok: true };
  }
  const secret = verificationSecretsByKeyId[keyId];
  if (!secret) {
    return { ok: false, code: "INTENT_SIGNING_KEY_UNKNOWN", message: `Unknown intent signing key id ${keyId}` };
  }
  const expected = createHmac("sha256", secret).update(payload, "utf8").digest("hex");
  if (expected !== intent.integrity.value) {
    return { ok: false, code: "INTENT_SIGNATURE_INVALID", message: "Intent signature verification failed" };
  }
  return { ok: true };
}

export function verifyApprovedIntentArtifact(
  artifact: ApprovedIntentArtifact,
  verificationSecretsByKeyId: Record<string, string>,
  asymmetricPublicKeysByKeyId?: AsymmetricKeyMap
): IntentValidationResult {
  const parsed = approvedIntentArtifactSchema.safeParse(artifact);
  if (!parsed.success) {
    return {
      ok: false,
      code: "ARTIFACT_SCHEMA_INVALID",
      message: parsed.error.issues.map((issue) => `${issue.path.join(".")}:${issue.message}`).join("; ")
    };
  }
  const keyId = artifact.signature.keyId;
  const payload = artifactSigningPayload({
    intentId: artifact.intentId,
    intentPayloadHash: artifact.intentPayloadHash,
    expiresAt: artifact.expiresAt,
    approvalState: artifact.approvalState,
    policyDecisionId: artifact.policyDecisionId,
    nonce: artifact.nonce,
    tokenVersion: artifact.tokenVersion
  });
  if (artifact.signature.algorithm === "ecdsa-p256-sha256") {
    const publicKey = asymmetricPublicKeysByKeyId?.[keyId];
    if (!publicKey) {
      return { ok: false, code: "ARTIFACT_SIGNING_KEY_UNKNOWN", message: `Unknown signing key id ${keyId}` };
    }
    if (!ecdsaVerify(payload, artifact.signature.value, publicKey)) {
      return { ok: false, code: "ARTIFACT_SIGNATURE_INVALID", message: "Artifact signature verification failed" };
    }
    return { ok: true };
  }
  const secret = verificationSecretsByKeyId[keyId];
  if (!secret) {
    return { ok: false, code: "ARTIFACT_SIGNING_KEY_UNKNOWN", message: `Unknown signing key id ${keyId}` };
  }
  const expected = createHmac("sha256", secret).update(payload, "utf8").digest("hex");
  if (expected !== artifact.signature.value) {
    return { ok: false, code: "ARTIFACT_SIGNATURE_INVALID", message: "Artifact signature verification failed" };
  }
  return { ok: true };
}

/**
 * Read-only set-like used for replay checks. A plain `Set<string>` satisfies
 * this, as does a durable consumed set (see `@manasvi/durable-store`).
 */
export interface ReadonlyConsumedSetLike {
  has(key: string): boolean;
}

export function validateExecutionAuthorization(input: {
  intent: unknown;
  artifact: unknown;
  verificationSecretsByKeyId: Record<string, string>;
  intentVerificationSecretsByKeyId?: Record<string, string>;
  /** ECDSA public keys (keyId -> PEM) for verifying asymmetric artifact signatures. */
  asymmetricPublicKeysByKeyId?: AsymmetricKeyMap;
  /** ECDSA public keys (keyId -> PEM) for verifying asymmetric intent signatures. */
  intentAsymmetricPublicKeysByKeyId?: AsymmetricKeyMap;
  now?: Date;
  consumedArtifactIds?: ReadonlyConsumedSetLike;
  consumedArtifactNonces?: ReadonlyConsumedSetLike;
}): IntentValidationResult {
  const parsedIntent = executionIntentSchema.safeParse(input.intent);
  if (!parsedIntent.success) {
    return {
      ok: false,
      code: "INTENT_SCHEMA_INVALID",
      message: parsedIntent.error.issues.map((issue) => `${issue.path.join(".")}:${issue.message}`).join("; ")
    };
  }
  const intent = parsedIntent.data;

  const parsedArtifact = approvedIntentArtifactSchema.safeParse(input.artifact);
  if (!parsedArtifact.success) {
    return {
      ok: false,
      code: "ARTIFACT_SCHEMA_INVALID",
      message: parsedArtifact.error.issues.map((issue) => `${issue.path.join(".")}:${issue.message}`).join("; ")
    };
  }
  const artifact = parsedArtifact.data;

  if (artifact.intentId !== intent.intentId) {
    return { ok: false, code: "INTENT_ARTIFACT_MISMATCH", message: "Artifact intentId does not match intent" };
  }
  if (artifact.intentVersion !== intent.intentVersion) {
    return { ok: false, code: "INTENT_VERSION_MISMATCH", message: "Artifact intent version does not match" };
  }

  const computedPayloadHash = computeExecutionIntentPayloadHash(intent.snapshot);
  if (intent.payloadHash !== computedPayloadHash) {
    return { ok: false, code: "INTENT_PAYLOAD_HASH_INVALID", message: "Intent payload hash does not match snapshot" };
  }
  if (artifact.intentPayloadHash !== intent.payloadHash) {
    return {
      ok: false,
      code: "ARTIFACT_PAYLOAD_HASH_MISMATCH",
      message: "Artifact payload hash does not match intent payload hash"
    };
  }

  const intentSignatureVerification = verifyExecutionIntentSignature(
    intent,
    input.intentVerificationSecretsByKeyId ?? input.verificationSecretsByKeyId,
    input.intentAsymmetricPublicKeysByKeyId ?? input.asymmetricPublicKeysByKeyId
  );
  if (!intentSignatureVerification.ok) {
    return intentSignatureVerification;
  }

  const signatureVerification = verifyApprovedIntentArtifact(
    artifact,
    input.verificationSecretsByKeyId,
    input.asymmetricPublicKeysByKeyId
  );
  if (!signatureVerification.ok) {
    return signatureVerification;
  }

  const now = input.now ?? new Date();
  if (new Date(intent.snapshot.expiresAt).getTime() <= now.getTime()) {
    return { ok: false, code: "INTENT_EXPIRED", message: "Intent is expired" };
  }
  if (new Date(artifact.expiresAt).getTime() <= now.getTime()) {
    return { ok: false, code: "APPROVAL_ARTIFACT_EXPIRED", message: "Approval artifact is expired" };
  }

  if (input.consumedArtifactIds?.has(artifact.artifactId)) {
    return { ok: false, code: "ARTIFACT_ALREADY_CONSUMED", message: "Approval artifact already consumed" };
  }
  if (input.consumedArtifactNonces?.has(artifact.nonce)) {
    return { ok: false, code: "ARTIFACT_NONCE_REPLAYED", message: "Approval artifact nonce already consumed" };
  }

  if (intent.lifecycle === "denied" || intent.lifecycle === "rejected" || intent.lifecycle === "invalid") {
    return { ok: false, code: "INTENT_NOT_EXECUTABLE_STATE", message: `Intent lifecycle ${intent.lifecycle} is not executable` };
  }
  if (intent.approval.required && intent.approval.state !== "approved") {
    return { ok: false, code: "INTENT_APPROVAL_NOT_GRANTED", message: "Intent requires approval but is not approved" };
  }
  if (artifact.approvalState === "approved" && intent.approval.state !== "approved") {
    return { ok: false, code: "APPROVAL_STATE_MISMATCH", message: "Artifact approved state does not match intent approval state" };
  }
  return { ok: true };
}

export function createApprovalRecord(input: {
  intent: ExecutionIntent;
  decision: "approved" | "rejected" | "expired" | "revoked";
  decidedBy: ExecutionIntent["snapshot"]["actor"];
  decidedAt: string;
  policyDecisionId: string;
  policyAuditRecordId: string;
  recordedByService: string;
  reason?: string;
}): ApprovalRecord {
  return approvalRecordSchema.parse({
    schemaVersion: "1.0",
    approvalRecordId: `approval-record:${randomUUID()}`,
    intentId: input.intent.intentId,
    intentPayloadHash: input.intent.payloadHash,
    ...(input.intent.approval.approvalRequestId ? { approvalRequestId: input.intent.approval.approvalRequestId } : {}),
    decision: input.decision,
    decidedBy: input.decidedBy,
    decidedAt: input.decidedAt,
    ...(input.reason ? { reason: input.reason } : {}),
    policyDecisionId: input.policyDecisionId,
    policyAuditRecordId: input.policyAuditRecordId,
    riskLevel: input.intent.snapshot.risk.level,
    actionClass: input.intent.snapshot.action.actionClass,
    targetResourceClass: input.intent.snapshot.target.resourceClass,
    targetResourceId: input.intent.snapshot.target.resourceId,
    trace: input.intent.snapshot.trace,
    recordedByService: input.recordedByService,
    recordedAt: new Date().toISOString()
  });
}
