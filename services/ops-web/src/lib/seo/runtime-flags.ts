export type SeoRuntimeFlags = Record<string, { enabled: boolean }>;

let flags: SeoRuntimeFlags = {};
let version = 0;
let loadedAt = 0;
const listeners = new Set<() => void>();

export function setSeoRuntimeFlags(next: SeoRuntimeFlags | null): void {
  flags = next ?? {};
  loadedAt = Date.now();
  version += 1;
  listeners.forEach((listener) => listener());
}

export function seoRuntimeFlagOn(name: string): boolean {
  return flags[name]?.enabled === true;
}

export function subscribeSeoRuntimeFlags(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const seoRuntimeFlagsVersion = () => version;
export const seoRuntimeFlagsLoadedAt = () => loadedAt;
