import { expect, it } from 'vitest';
import { MODEL_QUOTA_ERROR, modelTurnError } from '../src/model-error.js';

it('preserves structured model quota and HTTP 429 details from provider errors', () => {
  expect(modelTurnError('provider rejected the request', {
    response: { status: 429, headers: new Headers({ 'Retry-After': '120' }) },
  })).toEqual({ errorType: MODEL_QUOTA_ERROR, message: 'provider rejected the request', _meta: { statusCode: 429, retryAfter: '120' } });
  expect(modelTurnError('provider quota exhausted', {
    data: { error: { code: 'usage_limit_exceeded', resets_at: 1800000000 } },
  })).toEqual({
    errorType: MODEL_QUOTA_ERROR,
    message: 'provider quota exhausted',
    _meta: { retryAt: new Date(1800000000000).toISOString() },
  });
});

it('normalizes legacy adapter errors and preserves other terminal errors', () => {
  expect(modelTurnError('API Error: 429 throttled')).toMatchObject({ errorType: MODEL_QUOTA_ERROR, _meta: { statusCode: 429 } });
  expect(modelTurnError('429 rate limited')).toMatchObject({ errorType: MODEL_QUOTA_ERROR, _meta: { statusCode: 429 } });
  expect(modelTurnError('Codex turn failed: You’ve hit your usage limit.')).toMatchObject({ errorType: MODEL_QUOTA_ERROR });
  expect(modelTurnError("You've hit your limit · resets 1pm")).toMatchObject({ errorType: MODEL_QUOTA_ERROR });
  expect(modelTurnError('the context window limit was exceeded', { status: 400 })).toEqual({
    errorType: 'turnFailed', message: 'the context window limit was exceeded',
  });
});
