import { createHmac, timingSafeEqual } from 'crypto';

export const ASSET_SIGNING_KEY_ENV = 'PTT_META_ASSET_URL_SIGNING_KEY';

export function assetSigningKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = (env[ASSET_SIGNING_KEY_ENV] ?? '').trim();
  return key.length >= 32 ? key : null;
}

export function assetCanonical(tenantId: string, clientId: string, assetId: string, exp: number): string {
  return `content-asset-v1\n${tenantId.toLowerCase()}\n${clientId.toLowerCase()}\n${assetId.toLowerCase()}\n${exp}`;
}

export function verifyAssetSignature(input: {
  tenantId: string;
  clientId: string;
  assetId: string;
  exp: string | number;
  sig: string;
  nowSec?: number;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const key = assetSigningKey(input.env ?? process.env);
  if (!key || !input.sig) return false;
  const exp = Number(input.exp);
  if (!Number.isFinite(exp) || exp < (input.nowSec ?? Math.floor(Date.now() / 1000))) return false;
  const expect = createHmac('sha256', key).update(assetCanonical(input.tenantId, input.clientId, input.assetId, exp)).digest('hex');
  const left = Buffer.from(expect);
  const right = Buffer.from(String(input.sig));
  return left.length === right.length && timingSafeEqual(left, right);
}
