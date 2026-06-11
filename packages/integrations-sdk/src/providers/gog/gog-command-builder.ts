import { getGoogleCapability, type GoogleService } from "../../google-capabilities.js";
import {
  GOOGLE_G2_WRITE_BLOCKED_CAPABILITY_IDS,
  isG2ReadCapabilityId,
  validateGoogleCapabilityInput,
  validateGoogleNativeCapabilityInput,
  type CalendarCreateInput,
  type CalendarDeleteInput,
  type CalendarUpdateInput,
  type CalendarListInput,
  type ContactsSearchInput,
  type DocsExportInput,
  type DocsReadInput,
  type DriveReadInput,
  type DriveSearchInput,
  type GmailDraftInput,
  type GmailReadInput,
  type GmailSearchInput,
  type GmailSendInput
} from "../../google-capability-inputs.js";

export type GogOutputParserId =
  | "gmail.search"
  | "gmail.message"
  | "gmail.mutation"
  | "calendar.list"
  | "calendar.mutation"
  | "calendar.delete"
  | "drive.search"
  | "drive.read"
  | "docs.read"
  | "contacts.search";

export interface GogCommandSpec {
  capabilityId: string;
  service: GoogleService;
  action: string;
  args: string[];
  timeoutMs?: number;
  maxStdoutBytes?: number;
  parser: GogOutputParserId;
  redaction?: {
    redactArgs?: string[];
  };
}

export class GogCommandBuilderError extends Error {
  status: "not_supported" | "blocked";

  constructor(message: string, status: "not_supported" | "blocked" = "not_supported") {
    super(message);
    this.name = "GogCommandBuilderError";
    this.status = status;
  }
}

function redactValues(...values: Array<string | undefined>): string[] {
  return values.filter((value): value is string => Boolean(value));
}

function commonArgs(enabledCommand: string): string[] {
  return ["--enable-commands", enabledCommand, "--no-input"];
}

function pushOptional(args: string[], flag: string, value: string | undefined): void {
  if (value) args.push(flag, value);
}

function csv(values: string[] | undefined): string | undefined {
  return values && values.length > 0 ? values.join(",") : undefined;
}

function gmailWriteArgs(value: GmailDraftInput | GmailSendInput, enabledCommand: string, command: string[]): string[] {
  const args = [...commonArgs(enabledCommand), "gmail", ...command];
  pushOptional(args, "--to", csv(value.to));
  pushOptional(args, "--cc", csv(value.cc));
  pushOptional(args, "--bcc", csv(value.bcc));
  args.push("--subject", value.subject);
  pushOptional(args, "--body", value.bodyText);
  pushOptional(args, "--body-html", value.bodyHtml);
  if ("replyToMessageId" in value) pushOptional(args, "--reply-to-message-id", value.replyToMessageId);
  args.push("--json");
  return args;
}

function calendarMutationFields(args: string[], value: CalendarCreateInput | CalendarUpdateInput["patch"]): void {
  pushOptional(args, "--summary", value.title);
  pushOptional(args, "--from", value.start);
  pushOptional(args, "--to", value.end);
  pushOptional(args, "--start-timezone", value.timezone);
  pushOptional(args, "--end-timezone", value.timezone);
  pushOptional(args, "--description", value.description);
  pushOptional(args, "--location", value.location);
  pushOptional(args, "--attendees", csv(value.attendees));
}

export function buildGogCommand(capabilityId: string, input: unknown): GogCommandSpec {
  const capability = getGoogleCapability(capabilityId);
  if (!capability) {
    throw new GogCommandBuilderError(`Unknown Google capability: ${capabilityId}`);
  }
  if (!capability.supportedBackends.includes("gog")) {
    throw new GogCommandBuilderError(`Capability ${capabilityId} does not support gog.`);
  }
  const writeCapableIds = new Set<string>([
    "google.gmail.draft",
    "google.gmail.send",
    "google.calendar.create",
    "google.calendar.update",
    "google.calendar.delete"
  ]);
  if (!isG2ReadCapabilityId(capabilityId) && !writeCapableIds.has(capabilityId)) {
    if ((GOOGLE_G2_WRITE_BLOCKED_CAPABILITY_IDS as readonly string[]).includes(capabilityId)) {
      throw new GogCommandBuilderError(`Capability ${capabilityId} is not enabled for gog execution yet.`, "blocked");
    }
    throw new GogCommandBuilderError(`Capability ${capabilityId} is not enabled for gog execution in G2.`);
  }

  const validated = validateGoogleNativeCapabilityInput(capabilityId, input);
  switch (capabilityId) {
    case "google.gmail.search": {
      const value = validated as GmailSearchInput;
      return {
        capabilityId,
        service: "gmail",
        action: "search",
        args: ["gmail", "search", "--query", value.query, "--limit", String(value.limit ?? 10), "--json"],
        parser: "gmail.search",
        redaction: { redactArgs: redactValues(value.query) }
      };
    }
    case "google.gmail.read": {
      const value = validated as GmailReadInput;
      const idArgs = value.messageId ? ["--message-id", value.messageId] : ["--thread-id", value.threadId!];
      return {
        capabilityId,
        service: "gmail",
        action: "read",
        args: ["gmail", "read", ...idArgs, "--json"],
        parser: "gmail.message",
        redaction: { redactArgs: redactValues(value.messageId, value.threadId) }
      };
    }
    case "google.gmail.draft": {
      const value = validated as GmailDraftInput;
      return {
        capabilityId,
        service: "gmail",
        action: "draft",
        args: gmailWriteArgs(value, "gmail.drafts.create", ["drafts", "create"]),
        parser: "gmail.mutation",
        redaction: { redactArgs: redactValues(csv(value.to), csv(value.cc), csv(value.bcc), value.subject, value.bodyText, value.bodyHtml) }
      };
    }
    case "google.gmail.send": {
      const value = validated as GmailSendInput;
      return {
        capabilityId,
        service: "gmail",
        action: "send",
        args: gmailWriteArgs(value, "gmail.send", ["send"]),
        parser: "gmail.mutation",
        redaction: { redactArgs: redactValues(csv(value.to), csv(value.cc), csv(value.bcc), value.subject, value.bodyText, value.bodyHtml) },
        timeoutMs: 20000
      };
    }
    case "google.calendar.list": {
      const value = validated as CalendarListInput;
      return {
        capabilityId,
        service: "calendar",
        action: "list",
        args: [
          "calendar",
          "list",
          "--calendar-id",
          value.calendarId ?? "primary",
          "--from",
          value.timeMin ?? "today",
          "--to",
          value.timeMax ?? "tomorrow",
          "--limit",
          String(value.limit ?? 10),
          "--json"
        ],
        parser: "calendar.list",
        redaction: { redactArgs: redactValues(value.calendarId) }
      };
    }
    case "google.calendar.create": {
      const value = validated as CalendarCreateInput;
      const args = [...commonArgs("calendar.create"), "calendar", "create", value.calendarId ?? "primary"];
      calendarMutationFields(args, value);
      args.push("--send-updates", value.attendees && value.attendees.length > 0 ? "all" : "none", "--json");
      return {
        capabilityId,
        service: "calendar",
        action: "create",
        args,
        parser: "calendar.mutation",
        redaction: { redactArgs: redactValues(value.title, value.description, value.location, csv(value.attendees)) },
        timeoutMs: 20000
      };
    }
    case "google.calendar.update": {
      const value = validated as CalendarUpdateInput;
      const args = [...commonArgs("calendar.update"), "calendar", "update", value.calendarId ?? "primary", value.eventId];
      calendarMutationFields(args, value.patch);
      args.push("--send-updates", value.patch.attendees && value.patch.attendees.length > 0 ? "all" : "none", "--json");
      return {
        capabilityId,
        service: "calendar",
        action: "update",
        args,
        parser: "calendar.mutation",
        redaction: { redactArgs: redactValues(value.eventId, value.patch.title, value.patch.description, value.patch.location, csv(value.patch.attendees)) },
        timeoutMs: 20000
      };
    }
    case "google.calendar.delete": {
      const value = validated as CalendarDeleteInput;
      return {
        capabilityId,
        service: "calendar",
        action: "delete",
        args: [...commonArgs("calendar.delete"), "calendar", "delete", value.calendarId ?? "primary", value.eventId, "--send-updates", "all", "--force", "--json"],
        parser: "calendar.delete",
        redaction: { redactArgs: redactValues(value.eventId) },
        timeoutMs: 15000
      };
    }
    case "google.drive.search": {
      const value = validated as DriveSearchInput;
      const args = ["drive", "search"];
      if (value.query) args.push("--query", value.query);
      if (value.mimeType) args.push("--mime-type", value.mimeType);
      args.push("--limit", String(value.limit ?? 10), "--json");
      return {
        capabilityId,
        service: "drive",
        action: "search",
        args,
        parser: "drive.search",
        redaction: { redactArgs: redactValues(value.query) }
      };
    }
    case "google.drive.read": {
      const value = validated as DriveReadInput;
      const args = ["drive", "read", "--file-id", value.fileId, "--json"];
      if (value.exportMimeType) args.splice(args.length - 1, 0, "--export-mime-type", value.exportMimeType);
      return {
        capabilityId,
        service: "drive",
        action: "read",
        args,
        parser: "drive.read",
        redaction: { redactArgs: redactValues(value.fileId) }
      };
    }
    case "google.docs.read": {
      const value = validated as DocsReadInput;
      return {
        capabilityId,
        service: "docs",
        action: "read",
        args: ["docs", "read", "--document-id", value.documentId, "--format", value.format ?? "text", "--json"],
        parser: "docs.read",
        redaction: { redactArgs: redactValues(value.documentId) }
      };
    }
    case "google.docs.export": {
      const value = validated as DocsExportInput;
      return {
        capabilityId,
        service: "docs",
        action: "export",
        args: ["docs", "export", "--document-id", value.documentId, "--format", value.format ?? "txt", "--json"],
        parser: "docs.read",
        redaction: { redactArgs: redactValues(value.documentId) },
        ...(value.format === "pdf" ? { maxStdoutBytes: 2 * 1024 * 1024 } : {})
      };
    }
    case "google.contacts.search": {
      const value = validated as ContactsSearchInput;
      return {
        capabilityId,
        service: "contacts",
        action: "search",
        args: ["contacts", "search", "--query", value.query, "--limit", String(value.limit ?? 10), "--json"],
        parser: "contacts.search",
        redaction: { redactArgs: redactValues(value.query) }
      };
    }
    default:
      throw new GogCommandBuilderError(`Capability ${capabilityId} is not enabled for gog execution in G2.`);
  }
}
