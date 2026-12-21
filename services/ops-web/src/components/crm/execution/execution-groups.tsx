'use client';

import { useMemo, useState, type ReactNode } from 'react';

const PAGE = 40;

export function GroupedBlocks<T>({
  rows,
  groupKey,
  groupLabel,
  flags,
  render,
}: {
  rows: T[];
  groupKey: (row: T) => string;
  groupLabel: (row: T, key: string) => string;
  flags: (row: T) => { active?: boolean; overdue?: boolean; review?: boolean };
  render: (rows: T[]) => ReactNode;
}) {
  const groups = useMemo(() => {
    const map = new Map<string, T[]>();
    for (const row of rows) {
      const key = groupKey(row) || 'KHAC';
      const list = map.get(key) ?? [];
      list.push(row);
      map.set(key, list);
    }
    return [...map.entries()].map(([key, list]) => {
      let active = 0;
      let overdue = 0;
      let review = 0;
      for (const row of list) {
        const flag = flags(row);
        if (flag.active) active += 1;
        if (flag.overdue) overdue += 1;
        if (flag.review) review += 1;
      }
      return { key, label: groupLabel(list[0], key), rows: list, total: list.length, active, overdue, review };
    });
  }, [rows, groupKey, groupLabel, flags]);

  const defaults = useMemo(() => {
    const hot = groups.filter((g) => g.overdue || g.active || g.review).map((g) => g.key);
    return new Set(hot.length ? hot : groups[0] ? [groups[0].key] : []);
  }, [groups]);
  const [open, setOpen] = useState<Set<string> | null>(null);
  const [page, setPage] = useState<Record<string, number>>({});
  const openSet = open ?? defaults;

  if (!groups.length) return null;
  return (
    <div className="mxw-groups">
      {groups.map((g) => {
        const isOpen = openSet.has(g.key);
        const paged = g.rows.length > 80;
        const pageIndex = page[g.key] ?? 0;
        const pages = Math.max(1, Math.ceil(g.rows.length / PAGE));
        const slice = paged ? g.rows.slice(pageIndex * PAGE, pageIndex * PAGE + PAGE) : g.rows;
        return (
          <section key={g.key} className="mxw-group">
            <button
              type="button"
              className="mxw-group__head"
              aria-expanded={isOpen}
              onClick={() => {
                const next = new Set(openSet);
                if (next.has(g.key)) next.delete(g.key);
                else next.add(g.key);
                setOpen(next);
              }}
            >
              <span>
                <span className="mxw-group__chev" aria-hidden>{isOpen ? '▾' : '▸'}</span>
                {g.label}
              </span>
              <span className="mxw-group__counts">
                {g.total} · đang làm {g.active} · quá hạn {g.overdue} · chờ duyệt {g.review}
              </span>
            </button>
            {isOpen ? (
              <div className="mxw-group__body">
                {render(slice)}
                {paged ? (
                  <div className="mxw-pager">
                    <button type="button" className="mxw-btn mxw-btn--sm" disabled={pageIndex <= 0} onClick={() => setPage({ ...page, [g.key]: pageIndex - 1 })}>
                      Trước
                    </button>
                    <span className="mxw-note">
                      {pageIndex + 1}/{pages}
                    </span>
                    <button
                      type="button"
                      className="mxw-btn mxw-btn--sm"
                      disabled={pageIndex >= pages - 1}
                      onClick={() => setPage({ ...page, [g.key]: pageIndex + 1 })}
                    >
                      Sau
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
