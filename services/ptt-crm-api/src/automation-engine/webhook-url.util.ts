export function webhookHostAllowed(url: string, hosts: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
  return hosts.some((allowed) => {
    const name = allowed.trim().toLowerCase();
    return name !== '' && (host === name || host.endsWith(`.${name}`));
  });
}
