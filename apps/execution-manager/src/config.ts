import { z } from "zod";

import { baseServiceConfigSchema, loadValidatedConfig } from "@manasvi/service-runtime";
import { egressWhitelistPolicySchema } from "@manasvi/contracts";

export const executionConfigSchema = baseServiceConfigSchema.extend({
  serviceName: z.literal("execution-manager"),
  port: z.number().int().min(1).max(65535).default(4104),
  policyServiceBaseUrl: z.string().url().default("http://policy-service:4103"),
  internalAuthIssuer: z.string().min(1).default("manasvi.internal.auth"),
  internalAuthAudience: z.string().min(1).default("manasvi.internal.services"),
  internalAuthKeyId: z.string().min(1),
  internalAuthSigningSecret: z.string().min(1),
  internalAuthVerificationKeys: z.record(z.string().min(1)).refine((value) => Object.keys(value).length > 0, {
    message: "At least one internal auth verification key is required"
  }),
  intentVerificationKeys: z.record(z.string().min(1)).refine((value) => Object.keys(value).length > 0, {
    message: "At least one intent verification key is required"
  }),
  approvalVerificationKeys: z.record(z.string().min(1)).refine((value) => Object.keys(value).length > 0, {
    message: "At least one approval verification key is required"
  }),
  executionTokenTtlSeconds: z.number().int().positive().max(600).default(90),
  sandboxRootDir: z.string().min(1).default("/tmp/manasvi-runs"),
  sandboxMaxOutputBytes: z.number().int().positive().max(512 * 1024).default(64 * 1024),
  allowIncomingRawSecretValues: z.boolean().default(false),
  secretRefEnvMapJson: z.string().default("{}"),
  auditServiceBaseUrl: z.string().url().default("http://localhost:4107"),
  egressWhitelistPolicy: egressWhitelistPolicySchema,
  sandboxProfileDefault: z
    .enum(["read_only", "bounded_egress", "mutation_limited", "privileged_reviewed"])
    .default("read_only"),
  // SF-001: operator-controlled server-side shell command allowlist. Empty = shell
  // tool denied (fail-closed). Never sourced from tool invocation parameters.
  shellCommandAllowedCommands: z.array(z.string().min(1)).default([]),
  // SF-004: directory for durable replay/idempotency state. When unset, replay
  // protection is in-memory only (lost on restart). Set in production.
  replayStoreDir: z.string().min(1).optional(),
  // Retention for consumed-artifact/nonce/idempotency keys. MUST exceed the
  // approved-artifact and intent TTLs, otherwise a replay could land after the
  // record is pruned but while the artifact is still valid.
  replayRetentionSeconds: z.number().int().positive().max(86400).default(3600),
  // SF-003: set true only when the sandbox worker runs inside an OS-isolated
  // (containerized) environment. When false, tools whose manifest declares
  // requiresNativeIsolation are refused (fail-closed) because the JS-level
  // sandbox cannot contain native processes/addons.
  sandboxContainerized: z.boolean().default(false),
  // MCP servers to host and expose as governed tools (MCP_SERVERS_JSON).
  mcpServersJson: z.string().default("")
});

export type ExecutionManagerConfig = z.infer<typeof executionConfigSchema>;

function parseKeyMap(value: string | undefined): Record<string, string> {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .reduce<Record<string, string>>((acc, entry) => {
      const separator = entry.indexOf(":");
      if (separator <= 0 || separator >= entry.length - 1) {
        return acc;
      }
      const keyId = entry.slice(0, separator).trim();
      const secret = entry.slice(separator + 1).trim();
      if (!keyId || !secret) {
        return acc;
      }
      acc[keyId] = secret;
      return acc;
    }, {});
}

export async function loadExecutionManagerConfig(): Promise<ExecutionManagerConfig> {
  return loadValidatedConfig({
    serviceName: "execution-manager",
    schema: executionConfigSchema,
    buildConfig: async ({ env, profile, secrets }) => {
      const internalAuthVerificationKeys = parseKeyMap(
        await secrets.require("INTERNAL_AUTH_VERIFICATION_KEYS")
      );
      const fromIntentVerificationEnv = parseKeyMap((env.INTENT_VERIFICATION_KEYS ?? "").trim());
      const intentSigningKeyId = env.INTENT_SIGNING_KEY_ID?.trim();
      const intentSigningSecret = env.INTENT_SIGNING_SECRET?.trim();
      const intentVerificationKeys: Record<string, string> = {
        ...internalAuthVerificationKeys,
        ...fromIntentVerificationEnv
      };
      if (intentSigningKeyId && intentSigningSecret) {
        intentVerificationKeys[intentSigningKeyId] = intentSigningSecret;
      }

      return {
        ...(function () {
        const egressPolicyRaw =
          env.EXECUTION_EGRESS_WHITELIST_POLICY_JSON ??
          JSON.stringify({
            schemaVersion: "1.0",
            policyId: "egress:local-default-deny",
            description: "Default deny egress policy for local runtime",
            rules: []
          });
        let parsed: unknown;
        try {
          parsed = JSON.parse(egressPolicyRaw);
        } catch (error) {
          throw new Error(
            `Invalid EXECUTION_EGRESS_WHITELIST_POLICY_JSON: ${
              error instanceof Error ? error.message : "unknown parse error"
            }`
          );
        }
        const parsedPolicy = egressWhitelistPolicySchema.parse(parsed);
        if (profile !== "local") {
          return {
            egressWhitelistPolicy: parsedPolicy
          };
        }

        const localLoopbackRules = [
          { hostPattern: "127.0.0.1", port: 4100, protocol: "http" as const },
          { hostPattern: "localhost", port: 4100, protocol: "http" as const }
        ];
        const existing = new Set(
          parsedPolicy.rules.map((rule) => `${rule.protocol}:${rule.hostPattern}:${rule.port ?? "*"}`)
        );
        for (const rule of localLoopbackRules) {
          const key = `${rule.protocol}:${rule.hostPattern}:${rule.port}`;
          if (!existing.has(key)) parsedPolicy.rules.push(rule);
        }

        return {
          egressWhitelistPolicy: egressWhitelistPolicySchema.parse(parsedPolicy)
        };
      })(),
      serviceName: "execution-manager",
      serviceVersion: env.SERVICE_VERSION ?? "0.1.0",
      environment: profile,
      host: env.SERVICE_HOST ?? "0.0.0.0",
      port: Number(env.SERVICE_PORT ?? 4104),
      logLevel: env.LOG_LEVEL ?? "info",
      humanReadableLogs: env.HUMAN_LOGS === "true",
      policyServiceBaseUrl: env.POLICY_SERVICE_BASE_URL ?? "http://policy-service:4103",
      internalAuthIssuer: env.INTERNAL_AUTH_ISSUER ?? "manasvi.internal.auth",
      internalAuthAudience: env.INTERNAL_AUTH_AUDIENCE ?? "manasvi.internal.services",
      internalAuthKeyId: await secrets.require("INTERNAL_AUTH_KEY_ID"),
      internalAuthSigningSecret: await secrets.require("INTERNAL_AUTH_SIGNING_SECRET"),
      internalAuthVerificationKeys,
      intentVerificationKeys,
      approvalVerificationKeys: parseKeyMap(await secrets.require("APPROVAL_VERIFICATION_KEYS")),
      executionTokenTtlSeconds: Number(env.EXECUTION_TOKEN_TTL_SECONDS ?? 90),
      sandboxRootDir: env.SANDBOX_ROOT_DIR ?? "/tmp/manasvi-runs",
      sandboxMaxOutputBytes: Number(env.SANDBOX_MAX_OUTPUT_BYTES ?? 64 * 1024),
      allowIncomingRawSecretValues: env.EXECUTION_ALLOW_INCOMING_RAW_SECRET_VALUES === "true",
      secretRefEnvMapJson: env.SECRET_REF_ENV_MAP_JSON ?? "{}",
      auditServiceBaseUrl: env.AUDIT_SERVICE_BASE_URL ?? "http://localhost:4107",
      sandboxProfileDefault: env.SANDBOX_PROFILE_DEFAULT ?? "read_only",
      shellCommandAllowedCommands: (env.EXECUTION_SHELL_ALLOWED_COMMANDS ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
      ...(env.EXECUTION_REPLAY_STORE_DIR && env.EXECUTION_REPLAY_STORE_DIR.trim().length > 0
        ? { replayStoreDir: env.EXECUTION_REPLAY_STORE_DIR.trim() }
        : {}),
      replayRetentionSeconds: Number(env.EXECUTION_REPLAY_RETENTION_SECONDS ?? 3600),
      sandboxContainerized: env.EXECUTION_SANDBOX_CONTAINERIZED === "true",
      mcpServersJson: env.MCP_SERVERS_JSON ?? "",
      executionControlToken:
        profile === "staging" || profile === "production"
          ? await secrets.require("EXECUTION_CONTROL_TOKEN")
          : await secrets.optional("EXECUTION_CONTROL_TOKEN")
    };
    }
  });
}
