'use client';

import { seoScopeStatusText } from '@/lib/seo-uat-batch5-5';

type SeoWorkspaceScopeBarProps = {
  text: string;
};

export function SeoWorkspaceScopeBar({ text }: SeoWorkspaceScopeBarProps) {
  return (
    <p className="seo-workspace-scope" data-seo="workspace-scope" role="status">
      {text || seoScopeStatusText({})}
    </p>
  );
}
