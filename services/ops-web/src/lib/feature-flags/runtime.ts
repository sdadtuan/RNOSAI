const TRUTHY = ['1', 'true', 'yes', 'on'];
const LOCKED = ['0', 'false', 'no', 'off', 'locked'];

export type RuntimeFlagMap = Record<string, { enabled: boolean; source?: string }>;

let runtimeFlags: RuntimeFlagMap | null = null;
let version = 0;
const listeners = new Set<() => void>();

export function setRuntimeFlags(next: RuntimeFlagMap | null): void {
  runtimeFlags = next;
  version += 1;
  listeners.forEach((listener) => listener());
}

export function subscribeRuntimeFlags(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function runtimeFlagVersion(): number {
  return version;
}

export function publicLockedOff(raw: string | undefined): boolean {
  return LOCKED.includes((raw ?? '').trim().toLowerCase());
}

export function publicOn(raw: string | undefined): boolean {
  return TRUTHY.includes((raw ?? '0').trim().toLowerCase());
}

/** NEXT_PUBLIC locked off wins. Env on stays on. Otherwise runtime API, then build-time fallback. */
export function uiFlagEnabled(publicRaw: string | undefined, serverName: string, fallback: boolean): boolean {
  const text = (publicRaw ?? '').trim();
  if (publicRaw !== undefined && text !== '' && !publicOn(publicRaw)) return false;
  if (publicOn(publicRaw)) return true;
  const hit = runtimeFlags?.[serverName];
  if (hit) return Boolean(hit.enabled);
  return fallback;
}
