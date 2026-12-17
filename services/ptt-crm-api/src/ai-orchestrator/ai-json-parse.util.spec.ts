import { parseJsonObjectLenient } from './ai-json-parse.util';
import { classifyLlmError } from './ai-failover.util';

const F = String.fromCharCode(96).repeat(3);

describe('parseJsonObjectLenient', () => {
  it('parses plain JSON', () => {
    expect(parseJsonObjectLenient('{"a":1}')).toEqual({ a: 1 });
  });
  it('strips code fences and surrounding prose', () => {
    expect(parseJsonObjectLenient(F + 'json\n{"a":{"b":2}}\n' + F)).toEqual({ a: { b: 2 } });
    expect(parseJsonObjectLenient('Đây là kết quả: {"ok":true} xong.')).toEqual({ ok: true });
  });
  it('tolerates trailing commas', () => {
    expect(parseJsonObjectLenient('{"a":[1,2,],}')).toEqual({ a: [1, 2] });
  });
  it('returns null for non-objects', () => {
    expect(parseJsonObjectLenient('not json')).toBeNull();
    expect(parseJsonObjectLenient('[1,2]')).toBeNull();
  });
});

describe('classifyLlmError json_validate_failed', () => {
  it('treats Groq json_validate_failed as transient', () => {
    expect(classifyLlmError('LLM HTTP 400: {"error":{"code":"json_validate_failed"}}')).toBe('transient');
  });
  it('still treats 401 as billing_auth', () => {
    expect(classifyLlmError('LLM HTTP 401: unauthorized')).toBe('billing_auth');
  });
});
