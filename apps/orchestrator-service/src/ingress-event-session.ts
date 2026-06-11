import type { CanonicalEventEnvelope } from "@manasvi/contracts";

type IngressEventSession = CanonicalEventEnvelope["session"];

export function resolveIngressEventSessionId(session: IngressEventSession): string | undefined {
  return session.sessionId ?? session.conversationId;
}
