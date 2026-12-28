'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import type { SeoWorkspaceNavGroup } from '@/lib/seo-uat-batch5-5';

type SeoWorkspaceNavProps = {
  groups: SeoWorkspaceNavGroup[];
  ariaLabel: string;
};

function isActive(pathname: string, href: string): boolean {
  const path = href.split('?')[0];
  if (pathname === path) return true;
  if (path === '/email/hub' || path === '/seo/hub') return false;
  return pathname.startsWith(`${path}/`);
}

export function SeoWorkspaceNav({ groups, ariaLabel }: SeoWorkspaceNavProps) {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  if (groups.length === 0) return null;

  return (
    <nav className={`seo-workspace-nav${collapsed ? ' is-collapsed' : ''}`} aria-label={ariaLabel}>
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setCollapsed((value) => !value)}>
        {collapsed ? 'Mở menu SEO' : 'Thu gọn menu SEO'}
      </button>
      {collapsed ? null : groups.map((group) => (
        <div key={group.id} className={`seo-workspace-nav__group${group.id === 'advanced' ? ' is-advanced' : ''}`}>
          <span className="seo-workspace-nav__stage">{group.label}</span>
          <div className="module-sub-nav">
            {group.links.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className={isActive(pathname, link.href) ? 'active' : undefined}
              >
                {link.label}
              </Link>
            ))}
          </div>
        </div>
      ))}
    </nav>
  );
}
