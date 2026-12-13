import { BadRequestException } from '@nestjs/common';
import { isIP } from 'net';

export const BUDGET_SCOPES = ['global', 'customer', 'project'] as const;
export const BUDGET_PROVIDERS = [
  'openai',
  'gemini',
  'perplexity',
  'dataforseo',
  'pagespeed',
  'gsc',
  'other',
  'all',
] as const;

const SCOPE_SET = new Set<string>(BUDGET_SCOPES);
const PROVIDER_SET = new Set<string>(BUDGET_PROVIDERS);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface BudgetCapWrite {
  scope: string;
  scope_id?: string | null;
  provider: string;
  daily_cap_usd?: number | null;
  monthly_cap_usd?: number | null;
  active?: boolean;
}

export interface BudgetWriteBody {
  caps?: BudgetCapWrite[];
  hosts?: string[];
  approval_ttl_hours?: number;
}

export function assertBudgetWrite(body: BudgetWriteBody): void {
  for (const cap of body.caps ?? []) {
    if (!SCOPE_SET.has(cap.scope)) {
      throw new BadRequestException({ error: 'invalid_scope', scope: cap.scope });
    }
    if (!PROVIDER_SET.has(cap.provider)) {
      throw new BadRequestException({ error: 'invalid_provider', provider: cap.provider });
    }
    assertUsd(cap.daily_cap_usd, 'daily_cap_usd');
    assertUsd(cap.monthly_cap_usd, 'monthly_cap_usd');
    if (cap.scope !== 'global') {
      const scopeId = String(cap.scope_id ?? '').trim();
      if (!scopeId) throw new BadRequestException({ error: 'scope_id_required', scope: cap.scope });
      if (cap.scope === 'customer' && !/^[1-9]\d*$/.test(scopeId)) {
        throw new BadRequestException({ error: 'invalid_customer_scope_id', scope_id: scopeId });
      }
      if (cap.scope === 'project' && !UUID_RE.test(scopeId)) {
        throw new BadRequestException({ error: 'invalid_project_scope_id', scope_id: scopeId });
      }
    }
  }
  if (body.approval_ttl_hours != null) {
    const hours = body.approval_ttl_hours;
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
      throw new BadRequestException({ error: 'invalid_approval_ttl_hours', approval_ttl_hours: hours });
    }
  }
  for (const host of body.hosts ?? []) {
    assertPublicHostname(host);
  }
}

function assertUsd(value: number | null | undefined, field: string): void {
  if (value == null) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new BadRequestException({ error: 'invalid_amount', field, value });
  }
}

export function assertPublicHostname(host: string): string {
  const name = host.trim().toLowerCase().replace(/\.$/, '');
  if (!name || name.includes('*') || name.includes('/') || name.includes(':') || name.includes(' ')) {
    throw new BadRequestException({ error: 'invalid_webhook_host', host });
  }
  if (name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local') || name.endsWith('.internal')) {
    throw new BadRequestException({ error: 'invalid_webhook_host', host });
  }
  if (isIP(name)) {
    if (isPrivateOrLoopback(name)) throw new BadRequestException({ error: 'invalid_webhook_host', host });
    return name;
  }
  if (!HOST_RE.test(name)) throw new BadRequestException({ error: 'invalid_webhook_host', host });
  return name;
}

function isPrivateOrLoopback(ip: string): boolean {
  if (ip === '::1' || ip === '0.0.0.0') return true;
  const version = isIP(ip);
  if (version === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  return lower === '::1' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd');
}
