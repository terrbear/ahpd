/** A stable AHP turn error for a model provider's quota or HTTP 429 response. */
export const MODEL_QUOTA_ERROR = 'model_quota_exhausted';

type Row = Record<string, unknown>;
const row = (value: unknown): Row => typeof value === 'object' && value !== null ? value as Row : {};
const quotaCodes = new Set([
  MODEL_QUOTA_ERROR, 'quota_exhausted', 'quota_exceeded', 'insufficient_quota',
  'usage_limit_exceeded', 'usage_limit_reached', 'usagelimitexceeded', 'usagelimitreached',
  'rate_limit_error', 'rate_limit_exceeded', 'ratelimitexceeded', 'rate_limit_reached',
  'resource_exhausted', 'too_many_requests', 'toomanyrequests', 'credit_balance_exhausted',
]);

function retryHeader(value: unknown): unknown {
  if (typeof Headers !== 'undefined' && value instanceof Headers) return value.get('Retry-After');
  const headers = row(value);
  return headers['retry-after'] ?? headers['Retry-After'];
}

export function modelTurnError(message: string, cause?: unknown): Row {
  const root = row(cause);
  const detail = row(root.data);
  const response = row(root.response);
  const meta = row(root._meta);
  const evidence = [root, detail, response, meta, row(root.error), row(detail.error), row(response.data), row(root.cause)];
  const is429 = evidence.some((part) => [part.status, part.statusCode, part.httpStatus, part.code]
    .some((status) => status === 429 || status === '429'));
  const hasCode = evidence.some((part) => [part.code, part.type, part.errorType]
    .some((code) => typeof code === 'string' && quotaCodes.has(code.toLowerCase())));
  const quotedCode = [...message.matchAll(/"(?:code|type)"\s*:\s*"([^"]+)"/gi)]
    .some((match) => quotaCodes.has(match[1]?.toLowerCase() ?? ''));
  const has429Text = /^429\b|\b(?:https?(?:\/[0-9.]+)?(?: status(?: code)?)?[: ]+429|api error[: ]+429|429[ :]+too many requests)\b/i.test(message);
  const quotaText = /^(?:(?:codex|claude) turn failed: )?(?:you['’]ve hit your (?:usage limit\b|limit · resets )|rate limit exceeded|too many requests)/i.test(message.trim());
  if (!is429 && !hasCode && !quotedCode && !has429Text && !quotaText) return { errorType: 'turnFailed', message };

  const retryAfter = evidence.map((part) => part.retryAfter ?? retryHeader(part.headers))
    .find((value) => typeof value === 'string' && value.trim() !== '' || typeof value === 'number' && Number.isFinite(value));
  const retryAt = evidence.map((part) => part.retryAt ?? part.resetAt ?? part.resets_at).map((value) => {
    if (typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return Date.parse(value);
    if (typeof value === 'number' && value > 0 && value <= 8.64e12) return value >= 1e12 ? value : value * 1000;
    return NaN;
  }).find(Number.isFinite);
  return {
    errorType: MODEL_QUOTA_ERROR,
    message,
    _meta: {
      ...(is429 || has429Text ? { statusCode: 429 } : {}),
      ...(retryAfter !== undefined ? { retryAfter } : {}),
      ...(retryAt !== undefined ? { retryAt: new Date(retryAt).toISOString() } : {}),
    },
  };
}
