'use client';

import { useEffect, useId, useState } from 'react';
import { fetchSeoProjects, searchSeoCustomers } from '@/lib/seo-agent-api';
import type { SeoCustomerHit, SeoProjectHit } from '@/lib/seo-agent-contract';
import { avatarCode } from '@/lib/seo/vi-format';
import { formatSeoProjectLabel, seoStatusLabelVi } from '@/lib/seo-uat-batch5-5';

export interface ScopeValue {
  customerId: string;
  customerName: string;
  customerCode: string | null;
  projectId: string;
  projectName: string;
}

interface SeoScopeBarProps {
  token: string | null;
  value: ScopeValue;
  onChange: (next: ScopeValue) => void;
  compact?: boolean;
  projectCount?: number | null;
  tier?: string | null;
}

const EMPTY: ScopeValue = { customerId: '', customerName: '', customerCode: null, projectId: '', projectName: '' };

export function emptyScope(): ScopeValue {
  return { ...EMPTY };
}

function customerSub(hit: SeoCustomerHit, extra?: { projectCount?: number | null; tier?: string | null }): string {
  const parts: string[] = [];
  if (hit.code) parts.push(hit.code);
  if (extra?.projectCount != null) parts.push(`${extra.projectCount} dự án SEO`);
  if (extra?.tier) parts.push(extra.tier);
  return parts.join(' · ');
}

function projectSub(project: SeoProjectHit): string {
  const parts: string[] = [];
  if (project.domain) parts.push(project.domain);
  if (project.status) parts.push(seoStatusLabelVi(project.status));
  return parts.join(' · ');
}

export function SeoScopeBar({ token, value, onChange, compact = true, projectCount = null, tier = null }: SeoScopeBarProps) {
  const baseId = useId();
  const [open, setOpen] = useState<'customer' | 'project' | null>(null);
  const [customers, setCustomers] = useState<SeoCustomerHit[]>([]);
  const [projects, setProjects] = useState<SeoProjectHit[]>([]);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  useEffect(() => {
    if (!token || open !== 'customer') return;
    const timer = window.setTimeout(() => {
      void searchSeoCustomers(token, query.trim())
        .then((out) => setCustomers(out.data.map((row) => ({ id: row.id, name: row.name, code: row.code ?? null }))))
        .catch(() => setCustomers([]));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [token, open, query]);

  useEffect(() => {
    if (!token || !value.customerId) { setProjects([]); return; }
    void fetchSeoProjects(token, value.customerId)
      .then((out) => setProjects(out.data?.projects ?? []))
      .catch(() => setProjects([]));
  }, [token, value.customerId]);

  const pickCustomer = (hit: SeoCustomerHit) => {
    onChange({ ...value, customerId: hit.id, customerName: hit.name, customerCode: hit.code, projectId: '', projectName: '' });
    setOpen(null);
    setQuery('');
  };
  const pickProject = (project: SeoProjectHit | null) => {
    onChange({ ...value, projectId: project?.id ?? '', projectName: project?.name ?? '' });
    setOpen(null);
  };

  const onKey = (event: React.KeyboardEvent, kind: 'customer' | 'project') => {
    const list = kind === 'customer' ? customers : projects;
    if (event.key === 'Escape') { setOpen(null); return; }
    if (event.key === 'ArrowDown') { event.preventDefault(); setActive((index) => Math.min(index + 1, list.length - 1)); }
    if (event.key === 'ArrowUp') { event.preventDefault(); setActive((index) => Math.max(index - 1, 0)); }
    if (event.key === 'Enter' && list[active]) {
      event.preventDefault();
      if (kind === 'customer') pickCustomer(list[active] as SeoCustomerHit);
      else pickProject(list[active] as SeoProjectHit);
    }
  };

  const listId = `${baseId}-list`;
  return (
    <div className={`scopebar${compact ? ' scope-bc' : ''}`} data-sa="scopebar">
      <span className="scope-lbl">Khách hàng</span>
      <div className="scope-pop">
        <button type="button" className="scope-sel" aria-haspopup="listbox" aria-expanded={open === 'customer'} aria-controls={listId} onClick={() => { setOpen(open === 'customer' ? null : 'customer'); setActive(0); setQuery(''); }}>
          <span className="av" data-sa="scope-avatar">{avatarCode(value.customerCode)}</span>
          <span>{value.customerName ? formatSeoProjectLabel({ name: value.customerName, domain: projects.find((project) => project.id === value.projectId)?.domain }) : 'Chọn khách hàng'}</span>
          <span className="car">▾</span>
        </button>
        {open === 'customer' ? (
          <div>
            <input className="fi" aria-label="Tìm khách hàng" value={query} autoFocus onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => onKey(event, 'customer')} />
            <ul id={listId} role="listbox" className="scope-list" aria-label="Khách hàng">
              {customers.map((hit, index) => (
                <li key={hit.id}>
                  <button type="button" role="option" id={`${baseId}-c-${index}`} aria-selected={value.customerId === hit.id} className={`combo-opt${value.customerId === hit.id ? ' sel' : ''}`} onMouseDown={() => pickCustomer(hit)}>
                    <span className="av">{avatarCode(hit.code)}</span>
                    <span><b>{hit.name}</b><small className="combo-sub" data-sa="combo-sub">{customerSub(hit, hit.id === value.customerId ? { projectCount, tier } : undefined)}</small></span>
                  </button>
                </li>
              ))}
              {customers.length === 0 ? <li className="combo-opt">Không có khách hàng khớp.</li> : null}
            </ul>
          </div>
        ) : null}
      </div>
      <span className="scope-lbl">Dự án</span>
      <div className="scope-pop">
        <button type="button" className="scope-sel" aria-haspopup="listbox" aria-expanded={open === 'project'} onClick={() => { setOpen(open === 'project' ? null : 'project'); setActive(0); }}>
          <span className="dotp" />
          <span>{value.projectName || (projects.length ? `Tất cả dự án (${projects.length})` : 'Tất cả dự án')}</span>
          <span className="car">▾</span>
        </button>
        {open === 'project' ? (
          <ul role="listbox" className="scope-list" aria-label="Dự án">
            <li>
              <button type="button" role="option" aria-selected={value.projectId === ''} className={`combo-opt${value.projectId === '' ? ' sel' : ''}`} onMouseDown={() => pickProject(null)}>
                <span><b>Tất cả dự án{projects.length ? ` (${projects.length})` : ''}</b></span>
              </button>
            </li>
            {projects.map((project) => (
              <li key={project.id}>
                <button type="button" role="option" aria-selected={value.projectId === project.id} className={`combo-opt${value.projectId === project.id ? ' sel' : ''}`} onMouseDown={() => pickProject(project)} onKeyDown={(event) => onKey(event, 'project')}>
                  <span><b>{project.name}</b><small className="combo-sub">{projectSub(project)}</small></span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
