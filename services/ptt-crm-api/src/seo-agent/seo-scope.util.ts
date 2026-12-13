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

export function assertClientAllowed(clientId: string | null | undefined, scope: ClientScope): boolean {
  if (!scope.restricted) return true;
  if (!clientId) return false;
  return scope.allowedClientIds.includes(clientId);
}
