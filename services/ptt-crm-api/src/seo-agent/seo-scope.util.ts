export interface ScopedRow {
  client_id: string | null;
}

export interface ClientScope {
  restricted: boolean;
  allowedClientIds: string[];
}

/** Restricted staff only see rows whose client_id is on their list. A null client_id stays hidden. */
export function filterByClientScope<T extends ScopedRow>(rows: T[], scope: ClientScope): T[] {
  if (!scope.restricted) return rows;
  const allowed = new Set(scope.allowedClientIds);
  return rows.filter((row) => row.client_id != null && row.client_id !== '' && allowed.has(row.client_id));
}

export function clientScopeIds(scope: ClientScope): string[] | null {
  if (!scope.restricted) return null;
  return scope.allowedClientIds;
}

/** Prefer an explicit client, then the only client a scoped user may use, then a lookup. */
export function pickOnboardingClientId(input: {
  explicit: string | null | undefined;
  restricted: boolean;
  allowedClientIds: string[];
  lookedUp: string | null;
}): string | null {
  const explicit = String(input.explicit ?? '').trim();
  if (explicit) return explicit;
  if (input.restricted && input.allowedClientIds.length === 1) return input.allowedClientIds[0];
  return input.lookedUp;
}

export function onboardingClientCode(domain: string, customerId: string): string {
  const raw = (domain || `kh${customerId}`).toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 28);
  return `seo${raw || 'site'}`.slice(0, 32);
}

export function assertClientAllowed(clientId: string | null | undefined, scope: ClientScope): boolean {
  if (!scope.restricted) return true;
  if (!clientId) return false;
  return scope.allowedClientIds.includes(clientId);
}
