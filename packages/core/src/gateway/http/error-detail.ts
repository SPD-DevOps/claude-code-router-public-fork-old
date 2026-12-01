/**
 * Aggregate-error detail enrichment.
 *
 * When every provider attempt fails, the core gateway responds with an
 * aggregate error whose per-attempt root causes (stage, status, message per
 * provider/credential) are kept in `error.attempts`. Most clients — including
 * Claude Code — only render `error.message`, so the actual failure reason
 * ("429 Throttling", "403 Model access denied", ...) stays invisible behind
 * the generic "All target providers failed." line.
 *
 * The helpers here expose the root cause through `error.message` for
 * single-field clients. Context-window errors from common OpenAI-compatible
 * servers are translated into the format Claude Code recognizes for its
 * max-token retry. Other failures receive a compact per-attempt summary.
 *
 * An attempt's own `message` is often itself a generic wrapper ("Upstream
 * request failed."); the real upstream cause then lives in
 * `error.attempts[].details` — either as structured fields (`message` +
 * `code`/`type`, Anthropic-style) or as an SSE error frame (`details.raw`,
 * provider-style). When the attempt message is generic, the summary falls
 * back to extracting the cause from `details`.
 */

const attemptMessageLimit = 200;
const attemptCountLimit = 8;
const attemptSummarySpacing = " | ";

const genericAttemptMessages = new Set(["upstream request failed", "upstream request failed."]);
const claudeContextLimitMessagePrefix = "input length and `max_tokens` exceed context limit:";

export type AggregateErrorAttempt = {
  details?: unknown;
  message?: unknown;
  stage?: unknown;
  status?: unknown;
};

type AggregateErrorPayload = {
  error?: {
    attempts?: unknown;
    message?: unknown;
  };
};

export const maxAggregateErrorDetailBodyBytes = 262_144;

/**
 * Returns the enriched JSON text for an aggregate error payload, or undefined
 * when the payload is not enrichable (not JSON, no `error.attempts`, nothing
 * new to add). Context-limit translation uses only the final attempt because
 * it is the failure ultimately returned by the fallback chain. The payload
 * object is copied; the input is never mutated.
 */
export function appendAggregateErrorAttemptSummary(text: string, previousAttempts: Array<{
  error?: string;
  model?: string;
  statusCode?: number;
}> = []): string | undefined {
  let payload: AggregateErrorPayload;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    payload = parsed as AggregateErrorPayload;
  } catch {
    return undefined;
  }

  const parsedError = payload.error;
  if (typeof parsedError !== "object" || parsedError === null || Array.isArray(parsedError)) {
    return undefined;
  }
  if (typeof parsedError.message !== "string" || !Array.isArray(parsedError.attempts) || parsedError.attempts.length === 0) {
    return undefined;
  }
  let error = { ...parsedError, message: parsedError.message, attempts: parsedError.attempts as unknown[] };

  // CCR's model-chain wraps multiple core-gateway requests. The final core
  // error knows only its own attempts; retain earlier HTTP/network failures so
  // a last model-resolution error cannot hide a real quota or endpoint error.
  if (previousAttempts.length && !error.attempts.some(attempt =>
    typeof attempt === "object" && attempt !== null && "stage" in attempt && attempt.stage === "ccr_fallback"
  )) {
    error = {
      ...error,
      attempts: [
        ...previousAttempts.slice(-(attemptCountLimit - 1)).map(attempt => ({
          stage: "ccr_fallback",
          ...(attempt.statusCode ? { status: attempt.statusCode } : {}),
          ...(attempt.model ? { model: attempt.model } : {}),
          fallbackReason: attempt.statusCode ? `http:${attempt.statusCode}` : "network-error",
          message: `Model ${attempt.model ?? "unknown"}: ${attempt.statusCode ? `HTTP ${attempt.statusCode}` : "network error"}`
        })),
        ...error.attempts
      ]
    };
    payload = { ...payload, error };
  }

  const contextLimitMessage = finalAttemptContextLimitMessage(error.attempts);
  if (contextLimitMessage) {
    if (error.message === contextLimitMessage) {
      return undefined;
    }
    const translated: AggregateErrorPayload = {
      ...payload,
      error: { ...error, message: contextLimitMessage }
    };
    return `${JSON.stringify(translated)}\n`;
  }

  const summary = formatAttemptSummaries(error.attempts);
  if (!summary || error.message.endsWith(summary)) {
    return undefined;
  }

  const enriched: AggregateErrorPayload = { ...payload, error: { ...error, message: `${error.message} ${summary}` } };
  return `${JSON.stringify(enriched)}\n`;
}

/**
 * Quota-exceeded normalization.
 *
 * Providers report an exhausted quota in many shapes: HTTP 402, HTTP 429 with
 * `insufficient_quota`, Anthropic "credit balance is too low" (400), Gemini
 * "Quota exceeded", 403s mentioning a spending/usage limit, and so on. Clients
 * (the team's harnesses, Claude Code) cannot tell those apart from plain rate
 * limiting, so when the whole fallback chain has failed because of quota the
 * error is rewritten into one stable shape:
 *   - status: the provider's own 402 or 429 is kept; any other status becomes 429;
 *   - error.type: "billing_error" for 402, "rate_limit_error" for 429;
 *   - error.code: "quota_exceeded";
 *   - error.message: "Cota excedida (quota exceeded) no provedor X: <cause>".
 * Only the final attempt decides, mirroring the context-limit translation: it
 * is the failure the fallback chain ultimately returned. Plain rate limiting
 * ("requests per minute") is not treated as quota.
 */
export const quotaExceededCode = "quota_exceeded";

const quotaExceededMessagePrefix = "Cota excedida (quota exceeded)";

const quotaSignals: readonly RegExp[] = [
  /\binsufficient[_\s-]?(quota|funds|credits?|balance)\b/i,
  /\bquota[_\s-]?(exceeded|exhausted|limit|reached)\b/i,
  /\bexceeded (your |the |its )?(current )?(quota|usage limit|usage cap|spending limit|plan limit|monthly|daily|budget|credit)/i,
  /\b(reached|hit) (your |the |its )?(usage|spending|monthly|daily|weekly|plan|credit)[\w\s-]{0,20}(limit|cap|quota)/i,
  /\bcredit balance (is )?(too low|insufficient|exhausted)\b/i,
  /\b(out of|no (more )?|ran out of) credits?\b/i,
  /\busage[_\s-]?limit([_\s-]?reached)?\b/i,
  /\b(billing|payment)[_\s-]?(hard[_\s-]?limit|required|error|not[_\s-]?active)\b/i,
  /\bspending[_\s-]?limit\b/i,
  /\bpayment required\b/i,
  /\btoo many tokens per (day|week|month)\b/i,
  /\b(daily|weekly|monthly) (token |request )?(limit|quota|cap)\b/i
];

// Messages that look like quota text but are about the request itself.
const notQuotaSignals: readonly RegExp[] = [
  /context (limit|length|window)/i,
  /max_tokens/i,
  /maximum context/i
];

function attemptCandidateTexts(attempt: AggregateErrorAttempt & Record<string, unknown>): string[] {
  const texts: unknown[] = [attempt.message, attempt.code, attempt.type];
  const pushRecord = (value: unknown, depth = 0): void => {
    if (typeof value === "string") {
      texts.push(value);
      return;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value) || depth > 2) {
      return;
    }
    const record = value as Record<string, unknown>;
    texts.push(record.message, record.code, record.type, record.raw, record.reason, record.status);
    pushRecord(record.error, depth + 1);
  };
  pushRecord(attempt.details);
  return texts
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim());
}

function attemptIsQuotaExceeded(attempt: AggregateErrorAttempt & Record<string, unknown>): boolean {
  if (Number(attempt.status) === 402) {
    return true;
  }
  const texts = attemptCandidateTexts(attempt);
  if (texts.some((text) => notQuotaSignals.some((signal) => signal.test(text)))) {
    return false;
  }
  return texts.some((text) => quotaSignals.some((signal) => signal.test(text)));
}

function quotaProviderLabel(error: Record<string, unknown>, attempt: Record<string, unknown>): string | undefined {
  const fromAttempt = primitiveLabel(attempt.provider) ?? primitiveLabel(attempt.providerName);
  if (fromAttempt) {
    return fromAttempt;
  }
  const targets = error.target_providers;
  if (Array.isArray(targets)) {
    const labels = targets.map(primitiveLabel).filter((label): label is string => Boolean(label));
    if (labels.length) {
      return labels.join(", ");
    }
  }
  return primitiveLabel(error.provider);
}

export type QuotaExceededRewrite = {
  /** Status to send to the client: the provider's 402/429, or 429. */
  status: 402 | 429;
  text: string;
};

/**
 * Rewrites an error body into the normalized quota-exceeded shape when the
 * final failure was a quota error, or returns undefined (not JSON, not an
 * error, not quota, already normalized). Handles the core gateway's aggregate
 * error (`error.attempts`) and plain pass-through provider errors.
 */
export function rewriteQuotaExceededError(text: string, responseStatus: number): QuotaExceededRewrite | undefined {
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const error = payload.error;
  if (typeof error !== "object" || error === null || Array.isArray(error)) {
    return undefined;
  }
  const errorRecord = error as Record<string, unknown>;
  if (errorRecord.code === quotaExceededCode) {
    return undefined;
  }

  const attempts = Array.isArray(errorRecord.attempts) && errorRecord.attempts.length > 0
    ? errorRecord.attempts as unknown[]
    // Pass-through provider error: the error object itself is the only attempt.
    : [{ status: responseStatus, message: errorRecord.message, details: errorRecord }];
  const finalAttempt = attempts[attempts.length - 1];
  if (typeof finalAttempt !== "object" || finalAttempt === null || Array.isArray(finalAttempt)) {
    return undefined;
  }
  const final = finalAttempt as AggregateErrorAttempt & Record<string, unknown>;
  if (!attemptIsQuotaExceeded(final)) {
    return undefined;
  }

  const finalStatus = Number(final.status);
  const status: 402 | 429 = finalStatus === 402 || (finalStatus !== 429 && responseStatus === 402)
    ? 402
    : 429;
  // Prefer the text that actually describes the quota failure over a generic
  // wrapper such as "Upstream request failed.".
  const quotaText = attemptCandidateTexts(final).find((candidate) =>
    !isGenericAttemptMessage(candidate) && quotaSignals.some((signal) => signal.test(candidate)));
  const cause = (quotaText ? quotaText.slice(0, attemptMessageLimit) : undefined)
    ?? attemptSummaryMessage(final)
    ?? primitiveLabel(final.status)
    ?? "limite de uso atingido";
  const provider = quotaProviderLabel(errorRecord, final);
  const message = `${quotaExceededMessagePrefix}${provider ? ` no provedor ${provider}` : ""}: ${cause}`;
  const rewritten = {
    ...payload,
    error: {
      ...errorRecord,
      type: status === 402 ? "billing_error" : "rate_limit_error",
      code: quotaExceededCode,
      message
    }
  };
  return { status, text: `${JSON.stringify(rewritten)}\n` };
}

type ContextLimitCounts = {
  contextLimit: number;
  inputTokens: number;
  maxTokens: number;
};

function finalAttemptContextLimitMessage(attempts: unknown[]): string | undefined {
  const finalAttempt = attempts[attempts.length - 1];
  if (typeof finalAttempt !== "object" || finalAttempt === null || Array.isArray(finalAttempt)) {
    return undefined;
  }
  for (const message of contextLimitCandidateMessages(finalAttempt as AggregateErrorAttempt)) {
    const counts = parseContextLimitCounts(message);
    if (counts) {
      return `${claudeContextLimitMessagePrefix} ${counts.inputTokens} + ${counts.maxTokens} > ${counts.contextLimit}`;
    }
  }
  return undefined;
}

function contextLimitCandidateMessages(attempt: AggregateErrorAttempt): string[] {
  const candidates: unknown[] = [];
  if (typeof attempt.details === "object" && attempt.details !== null && !Array.isArray(attempt.details)) {
    const details = attempt.details as Record<string, unknown>;
    candidates.push(details.message);
    if (typeof details.error === "object" && details.error !== null && !Array.isArray(details.error)) {
      candidates.push((details.error as Record<string, unknown>).message);
    } else {
      candidates.push(details.error);
    }
    candidates.push(details.raw);
  }
  candidates.push(attempt.message);

  return [...new Set(candidates
    .filter((candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0)
    .map((candidate) => candidate.trim()))];
}

function parseContextLimitCounts(message: string): ContextLimitCounts | undefined {
  const canonical = /input length and\s+[`'"]?max_tokens[`'"]?\s+exceed context limit:\s*([\d,_]+)\s*\+\s*([\d,_]+)\s*>\s*([\d,_]+)/i.exec(message);
  if (canonical) {
    return validContextLimitCounts(canonical[1], canonical[2], canonical[3]);
  }

  const limitMatch = /maximum\s+context(?:\s+(?:length|window))?\s+(?:is|of|:)\s*([\d,_]+)\s+tokens?/i.exec(message);
  if (!limitMatch) {
    return undefined;
  }

  const messageParts = /([\d,_]+)(?:\s+tokens?)?\s+(?:from|in)\s+(?:(?:the|your)\s+)?(?:input\s+)?(?:messages?|prompt)\s*(?:,|;|and)\s*([\d,_]+)(?:\s+tokens?)?\s+(?:for|in)\s+(?:(?:the|your)\s+)?completion/i.exec(message);
  const explicitParts = /input(?:\s+(?:token count|length|tokens))?\s*(?:is|of|:|=)\s*([\d,_]+)(?:\s+tokens?)?[\s\S]{0,200}?[`'"]?max_tokens[`'"]?\s*(?:is|of|:|=)\s*([\d,_]+)/i.exec(message);
  const parts = messageParts ?? explicitParts;
  if (!parts) {
    return undefined;
  }
  return validContextLimitCounts(parts[1], parts[2], limitMatch[1]);
}

function validContextLimitCounts(
  inputTokensText: string,
  maxTokensText: string,
  contextLimitText: string
): ContextLimitCounts | undefined {
  const inputTokens = parseTokenCount(inputTokensText);
  const maxTokens = parseTokenCount(maxTokensText);
  const contextLimit = parseTokenCount(contextLimitText);
  if (
    inputTokens === undefined ||
    maxTokens === undefined ||
    contextLimit === undefined ||
    contextLimit <= 0 ||
    inputTokens <= contextLimit - maxTokens
  ) {
    return undefined;
  }
  return { contextLimit, inputTokens, maxTokens };
}

function parseTokenCount(value: string): number | undefined {
  const parsed = Number(value.replace(/[,_]/g, ""));
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function formatAttemptSummaries(attempts: unknown[]): string | undefined {
  const summaries: string[] = [];
  for (const attempt of attempts.slice(0, attemptCountLimit)) {
    if (typeof attempt !== "object" || attempt === null) {
      continue;
    }
    const record = attempt as AggregateErrorAttempt;
    const summary = formatAttemptSummary(record);
    if (summary) {
      summaries.push(summary);
    }
  }
  return summaries.length > 0 ? summaries.join(attemptSummarySpacing) : undefined;
}

function formatAttemptSummary(attempt: AggregateErrorAttempt): string | undefined {
  const stage = primitiveLabel(attempt.stage);
  const status = primitiveLabel(attempt.status);
  const message = attemptSummaryMessage(attempt);
  if (!stage && !status && !message) {
    return undefined;
  }
  const label = [stage, status].filter(Boolean).join("|");
  return label ? `[${label}] ${message ?? ""}`.trim() : (message ?? "");
}

/**
 * The message rendered for one attempt: the attempt's own message unless it is
 * a generic wrapper, in which case the upstream cause is extracted from
 * `attempt.details` (structured fields or an SSE error frame) when available.
 */
function attemptSummaryMessage(attempt: AggregateErrorAttempt): string | undefined {
  const message = typeof attempt.message === "string" && attempt.message.trim()
    ? attempt.message.trim().slice(0, attemptMessageLimit)
    : undefined;
  if (message && !isGenericAttemptMessage(message)) {
    return message;
  }
  const detailed = extractAttemptDetailMessage(attempt.details);
  return detailed ?? message;
}

function isGenericAttemptMessage(message: string): boolean {
  return genericAttemptMessages.has(message.trim().toLowerCase());
}

function extractAttemptDetailMessage(details: unknown): string | undefined {
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    return undefined;
  }
  const record = details as Record<string, unknown>;
  const direct = describeDetailError(record);
  if (direct) {
    return direct;
  }
  const raw = record.raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = parseSseErrorPayload(raw);
    const fromStream = parsed ? describeDetailError(parsed) : undefined;
    return fromStream ?? raw.trim().slice(0, attemptMessageLimit);
  }
  return undefined;
}

function describeDetailError(record: Record<string, unknown>): string | undefined {
  const message = typeof record.message === "string" ? record.message.trim() : "";
  const code = primitiveLabel(record.code) ?? primitiveLabel(record.type);
  if (message && code) {
    return `${code}: ${message}`.slice(0, attemptMessageLimit);
  }
  if (message) {
    return message.slice(0, attemptMessageLimit);
  }
  return code;
}

function parseSseErrorPayload(raw: string): Record<string, unknown> | undefined {
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) {
      continue;
    }
    const body = trimmed.slice("data:".length).trim();
    if (!body || body === "[DONE]") {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(body);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function primitiveLabel(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

/**
 * Whether an upstream error response is safe to buffer for enrichment:
 * declared JSON and a bounded content length. Streaming continues untouched
 * for anything else (no content length, oversized, SSE, ...).
 */
export function shouldBufferAggregateErrorBody(responseHeaders: Headers): boolean {
  const contentType = responseHeaders.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return false;
  }
  const contentLength = Number(responseHeaders.get("content-length"));
  return Number.isFinite(contentLength) && contentLength > 0 && contentLength <= maxAggregateErrorDetailBodyBytes;
}
