export interface EntityProfile {
  orgType?: string | null;
  legalName?: string | null;
  alternateNames?: string[];
  logoUrl?: string | null;
  description?: string | null;
  telephone?: string | null;
  email?: string | null;
  streetAddress?: string | null;
  addressLocality?: string | null;
  addressRegion?: string | null;
  postalCode?: string | null;
  addressCountry?: string | null;
  taxId?: string | null;
  foundingDate?: string | null;
  sameAs?: string[];
  faq?: Array<{ q?: string; a?: string }>;
  faqPageUrl?: string | null;
}

export interface SchemaProposal {
  pageUrl: string;
  schemaType: string;
  jsonld: Record<string, unknown>;
  valid: boolean;
  validation: { errors: string[]; warnings: string[] };
  reason: string;
  status: 'proposed' | 'invalid';
}

function isUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function clean(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_key, item) => {
    if (item === null || item === undefined || item === '' || (Array.isArray(item) && !item.length)) return undefined;
    return item;
  }));
}

export function buildSchemaProposals(input: {
  baseUrl: string;
  siteName: string;
  brandNames?: string[];
  codes: string[];
  profile: EntityProfile | null;
}): { proposals: SchemaProposal[]; notes: string[] } {
  const notes: string[] = [];
  const proposals: SchemaProposal[] = [];
  const profile = input.profile || {};
  const base = String(input.baseUrl || '').replace(/\/$/, '');
  const orgId = `${base}/#organization`;
  const codes = input.codes;
  const add = (schemaType: string, pageUrl: string, jsonld: Record<string, unknown>, reason: string) => {
    const errors: string[] = [];
    const warnings: string[] = [];
    let obj: Record<string, unknown> = {};
    try { obj = clean(jsonld) as Record<string, unknown>; } catch (err) {
      errors.push(`JSON lỗi: ${err instanceof Error ? err.message : 'invalid'}`);
    }
    if (obj['@context'] !== 'https://schema.org') errors.push('@context phải là https://schema.org');
    if (!obj['@type']) errors.push('thiếu @type');
    if (schemaType === 'Organization') {
      if (!obj.name) errors.push('thiếu name');
      if (!isUrl(String(obj.url || ''))) errors.push('url không hợp lệ');
      if (obj.logo && !isUrl(String(obj.logo))) errors.push('logo phải là URL tuyệt đối');
      if (!obj.logo) warnings.push('nên có logo');
      const sameAs = Array.isArray(obj.sameAs) ? obj.sameAs.map(String) : [];
      if (sameAs.some((url) => !isUrl(url))) errors.push('sameAs có URL không hợp lệ');
      if (new Set(sameAs).size !== sameAs.length) errors.push('sameAs bị trùng');
      if (sameAs.some((url) => url.startsWith('http:'))) warnings.push('sameAs nên dùng https');
      if (!obj.contactPoint && !obj.telephone && !obj.email) warnings.push('nên có telephone/email/contactPoint');
    }
    if (schemaType === 'WebSite') {
      if (!obj.name) errors.push('thiếu name');
      if (!isUrl(String(obj.url || ''))) errors.push('url không hợp lệ');
    }
    if (schemaType === 'FAQPage') {
      const main = Array.isArray(obj.mainEntity) ? obj.mainEntity as Array<Record<string, unknown>> : [];
      if (!main.length) errors.push('mainEntity rỗng');
      main.forEach((question, index) => {
        if (!question.name) errors.push(`câu ${index + 1} thiếu name`);
        const answer = question.acceptedAnswer as { text?: string } | undefined;
        if (!answer?.text) errors.push(`câu ${index + 1} thiếu acceptedAnswer.text`);
      });
      warnings.push('FAQ trong JSON-LD phải hiển thị y hệt trên trang');
    }
    proposals.push({
      pageUrl,
      schemaType,
      jsonld: obj,
      valid: errors.length === 0,
      validation: { errors, warnings },
      reason,
      status: errors.length === 0 ? 'proposed' : 'invalid',
    });
  };
  const sameAs = [...new Set((profile.sameAs || []).map((item) => String(item).trim()).filter(Boolean))];
  const needOrg = codes.includes('NO_ORG_SCHEMA');
  const needSameAs = codes.includes('NO_SAMEAS');
  if (needOrg || (needSameAs && sameAs.length)) {
    const address = profile.streetAddress ? {
      '@type': 'PostalAddress',
      streetAddress: profile.streetAddress,
      addressLocality: profile.addressLocality,
      addressRegion: profile.addressRegion,
      postalCode: profile.postalCode,
      addressCountry: profile.addressCountry || 'VN',
    } : null;
    add('Organization', `${base}/`, {
      '@context': 'https://schema.org',
      '@type': profile.orgType || 'Organization',
      '@id': orgId,
      name: profile.legalName || input.siteName,
      alternateName: (profile.alternateNames || []).length ? profile.alternateNames : (input.brandNames || []).slice(0, 3),
      url: `${base}/`,
      logo: profile.logoUrl,
      description: profile.description,
      telephone: profile.telephone,
      email: profile.email,
      taxID: profile.taxId,
      foundingDate: profile.foundingDate,
      address,
      sameAs,
    }, needOrg ? `WF06: NO_ORG_SCHEMA${needSameAs ? ' + NO_SAMEAS' : ''}` : 'WF06: NO_SAMEAS');
  }
  if (needSameAs && !sameAs.length) notes.push('Thiếu sameAs — điền URL hồ sơ chính thức vào entity profile.');
  if (codes.includes('NO_WEBSITE_SCHEMA')) {
    add('WebSite', `${base}/`, {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      '@id': `${base}/#website`,
      name: profile.legalName || input.siteName,
      url: `${base}/`,
      inLanguage: 'vi-VN',
      publisher: { '@id': orgId },
    }, 'WF06: NO_WEBSITE_SCHEMA');
  }
  if (codes.includes('NO_FAQ')) {
    const faq = (profile.faq || []).filter((item) => item?.q && item?.a).slice(0, 10);
    if (faq.length) {
      add('FAQPage', profile.faqPageUrl || `${base}/`, {
        '@context': 'https://schema.org',
        '@type': 'FAQPage',
        mainEntity: faq.map((item) => ({
          '@type': 'Question',
          name: String(item.q).trim(),
          acceptedAnswer: { '@type': 'Answer', text: String(item.a).trim() },
        })),
      }, 'WF06: NO_FAQ');
    } else notes.push('Thiếu FAQ thật trong entity profile. Không bịa câu hỏi.');
  }
  return { proposals, notes };
}
