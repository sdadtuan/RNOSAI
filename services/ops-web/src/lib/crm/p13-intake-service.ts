export function p13CodeForIntakeService(
  input: { slug: string; label?: string | null },
  services: Array<{ code: string; name?: string }>,
): string | null {
  const bySlug = p13CodeForIntakeSlug(input.slug, services);
  if (bySlug) return bySlug;
  const label = String(input.label ?? '').trim().toLowerCase();
  if (!label) return null;
  const hit = services.find((row) => String(row.name ?? '').trim().toLowerCase() === label);
  return hit ? hit.code.toUpperCase() : null;
}

export function p13CodeForIntakeSlug(
  slug: string,
  services: Array<{ code: string }>,
): string | null {
  const normalized = slug.trim().toUpperCase();
  if (!normalized || normalized === '_COMMON') return null;
  const direct = services.find((row) => row.code.toUpperCase() === normalized);
  return direct ? direct.code.toUpperCase() : null;
}