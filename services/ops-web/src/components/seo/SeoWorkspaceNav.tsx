'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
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
  if (groups.length === 0) return null;

  return (
    <nav className="seo-workspace-nav" aria-label={ariaLabel}>
      {groups.map((group) => (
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
