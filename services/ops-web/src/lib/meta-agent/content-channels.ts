/** Content Agent E7: API client for Kết nối kênh. The browser sends only the Bearer token. */
import { consoleCall } from '@/lib/meta-agent/console';

const BASE = '/content-channels';

export const PAGE_PERMISSIONS = [
  'pages_manage_posts',
  'pages_read_engagement',
  'pages_manage_engagement',
  'pages_read_user_engagement',
  'pages_show_list',
] as const;

export const IG_PERMISSIONS = ['instagram_basic'] as const;
export const IG_PUBLISH_ALIASES = ['instagram_content_publish', 'instagram_content_publishing'] as const;

export type ChannelConnection = {
  id: string;
  client_id: string;
  login_type: string;
  config_id: string | null;
  client_business_id: string | null;
  has_token: boolean;
  token_expires_at: string | null;
  status: string;
  last_error_code: string | null;
  last_checked_at: string | null;
};

export type ChannelFinding = {
  code: string;
  reason: string;
  evidence?: string;
  object_id?: string;
};

export type ChannelTarget = {
  id: string;
  client_id: string;
  connection_id: string;
  channel: string;
  page_id: string | null;
  ig_user_id: string | null;
  display_name: string | null;
  account_type: string | null;
  login_type: string;
  granted_permissions: string[];
  page_tasks: string[];
  ppa_status: string | null;
  has_page_token: boolean;
  status: string;
  last_error_code: string | null;
  last_checked_at: string | null;
  aud33: { clean: boolean; findings: ChannelFinding[] };
};

export type ChannelCaps = { caps: string[]; client_scope: '*' | string[] };

export function canManageChannels(caps: string[]): boolean {
  return caps.includes('content_channel:manage');
}

export function missingPermissions(target: ChannelTarget): string[] {
  const granted = new Set(target.granted_permissions ?? []);
  if (target.channel === 'fb_page') {
    return PAGE_PERMISSIONS.filter((name) => !granted.has(name));
  }
  const missing: string[] = IG_PERMISSIONS.filter((name) => !granted.has(name));
  if (!IG_PUBLISH_ALIASES.some((name) => granted.has(name))) missing.push('instagram_content_publish');
  return missing;
}

export function listChannels(token: string, clientId?: string) {
  const qs = clientId ? `?client_id=${encodeURIComponent(clientId)}` : '';
  return consoleCall<{ ok: boolean; connections: ChannelConnection[]; targets: ChannelTarget[] }>(token, `${BASE}${qs}`);
}

export function loadChannelCaps(token: string) {
  return consoleCall<{ ok: boolean } & ChannelCaps>(token, `${BASE}/me`);
}

export function registerConnection(token: string, body: Record<string, unknown>) {
  return consoleCall(token, `${BASE}/connections`, { method: 'POST', body: JSON.stringify(body) });
}

export function connectTarget(token: string, body: Record<string, unknown>) {
  return consoleCall(token, `${BASE}/targets`, { method: 'POST', body: JSON.stringify(body) });
}

export function refreshTarget(token: string, id: string) {
  return consoleCall(token, `${BASE}/targets/${id}/refresh`, { method: 'POST', body: JSON.stringify({}) });
}

export function disconnectTarget(token: string, id: string) {
  return consoleCall(token, `${BASE}/targets/${id}/disconnect`, { method: 'POST', body: JSON.stringify({}) });
}

export function disconnectConnection(token: string, id: string) {
  return consoleCall(token, `${BASE}/connections/${id}/disconnect`, { method: 'POST', body: JSON.stringify({}) });
}
