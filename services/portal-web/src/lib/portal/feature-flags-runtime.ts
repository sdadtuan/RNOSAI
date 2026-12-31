const TRUTHY = ['1', 'true', 'yes', 'on'];
const LOCKED = ['0', 'false', 'no', 'off', 'locked'];

let contentEnabled: boolean | null = null;
const listeners = new Set<() => void>();

export function setPortalRuntimeContent(enabled: boolean | null): void {
  contentEnabled = enabled;
  listeners.forEach((listener) => listener());
}

export function subscribePortalRuntimeFlags(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function portalRuntimeContent(publicRaw: string | undefined, fallback: boolean): boolean {
  const text = (publicRaw ?? '').trim().toLowerCase();
  if (text && LOCKED.includes(text)) return false;
  if (TRUTHY.includes(text)) return true;
  if (contentEnabled !== null) return contentEnabled;
  return fallback;
}
