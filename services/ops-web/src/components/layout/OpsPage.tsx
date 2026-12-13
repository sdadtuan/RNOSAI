import type { ReactNode } from 'react';
import { Breadcrumb, type BreadcrumbItem } from './Breadcrumb';

type OpsPageProps = {
  breadcrumb?: BreadcrumbItem[];
  breadcrumbExtra?: ReactNode;
  children: ReactNode;
  width?: 'default' | 'wide' | 'narrow' | 'full';
};

export function OpsPage({ breadcrumb, breadcrumbExtra, children, width = 'wide' }: OpsPageProps) {
  return (
    <main className={`ops-page ops-page--${width} bitrix-crm-page`}>
      <div className="bitrix-crm-page__inner">
        {breadcrumb?.length || breadcrumbExtra ? (
          <div className="bcrow">
            {breadcrumb?.length ? <Breadcrumb items={breadcrumb} /> : null}
            {breadcrumbExtra}
          </div>
        ) : null}
        {children}
      </div>
    </main>
  );
}
