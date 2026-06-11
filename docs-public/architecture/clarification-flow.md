# Clarification Flow

Manasvi asks counter-questions when a request is missing required information, refers to an ambiguous target, or would perform a risky action without enough context.

Clarification is different from approval:

- Clarification fills missing information.
- Approval authorizes a risky or mutating action.
- Answering a clarification never grants approval.

## When Manasvi asks

Manasvi should ask a clear question before tool execution when required information is missing.

Examples:

- `Create a meeting tomorrow.`  
  Manasvi asks: `What time should I schedule the meeting for tomorrow?`

- `Send an email to Rahul.`  
  Manasvi asks for the missing email content, and may ask which Rahul if the recipient is ambiguous.

- `Delete old files.`  
  Manasvi asks which files and what should count as old.

## When Manasvi should not ask

Manasvi should avoid unnecessary questions when a safe default or transparent assumption is enough.

Example:

- `Summarize my latest email from GitHub.`  
  Manasvi can search for the latest matching email without asking first.

## Runtime flow

```text
User request
  -> Planner / runtime validation
  -> Clarification required, if information is missing
  -> Pending clarification stored
  -> User answers
  -> Original task resumes
  -> Policy is re-run
  -> Approval is requested if required
  -> Tool executes only after validation and governance pass
```

## API shape

When clarification is needed, Manasvi returns an `awaiting_clarification` outcome with a structured clarification decision:

```json
{
  "status": "awaiting_clarification",
  "reasonCode": "CLARIFICATION_REQUIRED",
  "responseText": "What time should I schedule the meeting for tomorrow?",
  "clarification": {
    "type": "clarification_required",
    "clarificationId": "clar:...",
    "reason": "ambiguous_time",
    "question": "What time should I schedule the meeting for tomorrow?",
    "expectedAnswer": {
      "type": "datetime"
    },
    "audit": {
      "riskLevel": "high",
      "toolExecutionBlocked": true,
      "approvalGranted": false
    }
  }
}
```

## CLI

For CLI sessions:

```bash
pnpm manasvi clarifications list
pnpm manasvi clarifications continue <clarificationId> "3 PM"
pnpm manasvi continue <clarificationId> "3 PM"
```

The local implementation currently stores pending clarification state in orchestrator process memory. Durable list, inspect, and cancel APIs are planned.

## Security boundaries

- Tools are not executed while required fields are missing.
- User answers cannot grant approval.
- User answers cannot choose a backend or provider directly.
- Policy and approval are re-run after clarification.
- Sensitive answer content is redacted in audit observations.
- Internal chain-of-thought is never exposed.
