const INDUSTRY_ALIASES: Record<string, string> = {
  'thiet-ke-website': 'thiet-ke-website',
  'thiet ke website': 'thiet-ke-website',
  'thiet ke web': 'thiet-ke-website',
  'thiet ke trang web': 'thiet-ke-website',
  'lam website': 'thiet-ke-website',
  'lam web': 'thiet-ke-website',
  'lam trang web': 'thiet-ke-website',
  'dich vu thiet ke website': 'thiet-ke-website',
  'ban hang': 'ban-hang',
  'ban-hang': 'ban-hang',
  spa: 'spa',
  'nha khoa': 'nha-khoa',
  'nha-khoa': 'nha-khoa',
  'bat dong san': 'bat-dong-san',
  'bat-dong-san': 'bat-dong-san',
  'doanh nghiep': 'doanh-nghiep',
  'doanh-nghiep': 'doanh-nghiep',
  'noi that': 'noi-that',
  'noi-that': 'noi-that',
  'giao duc': 'giao-duc',
  'giao-duc': 'giao-duc',
  'khach san': 'khach-san',
  'khach-san': 'khach-san',
  'cong nghe': 'cong-nghe',
  'cong-nghe': 'cong-nghe',
  'nha hang': 'nha-hang',
  'nha-hang': 'nha-hang',
  'o to': 'o-to',
  'o-to': 'o-to',
  'trang suc': 'trang-suc',
  'trang-suc': 'trang-suc',
  gym: 'gym',
  'thu cung': 'thu-cung',
  'thu-cung': 'thu-cung',
  chung: 'chung',
  agency: 'agency',
};

function foldIndustry(industry: string): string {
  return industry
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[_/]+/g, ' ')
    .replace(/[^a-z0-9\s-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Trim, lowercase, strip Vietnamese accents, then map known industry names to catalog slugs. */
export function normalizeGeoIndustry(industry: string): string {
  const folded = foldIndustry(industry);
  if (!folded) return '';
  if (INDUSTRY_ALIASES[folded]) return INDUSTRY_ALIASES[folded];
  const hyphenated = folded.replace(/\s+/g, '-');
  if (INDUSTRY_ALIASES[hyphenated]) return INDUSTRY_ALIASES[hyphenated];
  return hyphenated;
}
