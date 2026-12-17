'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';

type DepTarget = { _key: string; item_code?: string | null; title: string };

function depCode(row: DepTarget): string {
  return (row.item_code ?? (row.title.slice(0, 12) || 'Việc')).trim();
}

export function ImplPlanDepsPicker({
  currentKey,
  allRows,
  value,
  disabled,
  onChange,
}: {
  currentKey: string;
  allRows: DepTarget[];
  value: string[];
  disabled?: boolean;
  onChange: (keys: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const others = useMemo(
    () => allRows.filter((row) => row._key !== currentKey),
    [allRows, currentKey],
  );

  const selectedRows = useMemo(
    () => others.filter((row) => value.includes(row._key)),
    [others, value],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return others;
    return others.filter(
      (row) =>
        depCode(row).toLowerCase().includes(q) ||
        (row.title ?? '').toLowerCase().includes(q),
    );
  }, [others, query]);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    function onPointer(e: MouseEvent) {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onPointer);
    };
  }, [open]);

  function toggle(key: string) {
    const set = new Set(value);
    if (set.has(key)) set.delete(key);
    else set.add(key);
    onChange([...set]);
  }

  if (disabled) {
    return selectedRows.length ? (
      <div className="impl-plan-deps is-readonly">
        {selectedRows.map((row) => (
          <span key={row._key} className="impl-plan-dep-chip" title={row.title}>
            {depCode(row)}
          </span>
        ))}
      </div>
    ) : null;
  }

  return (
    <div className="impl-plan-deps" ref={rootRef}>
      {selectedRows.map((row) => (
        <button
          key={row._key}
          type="button"
          className="impl-plan-dep-chip"
          title={row.title}
          onClick={() => toggle(row._key)}
        >
          {depCode(row)}
          <span aria-hidden>×</span>
        </button>
      ))}
      <button
        type="button"
        className="impl-plan-dep-add"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
      >
        + Làm sau
      </button>
      {open ? (
        <div id={panelId} className="impl-plan-deps__pop">
          {others.length > 8 ? (
            <input
              className="impl-plan-input"
              type="search"
              placeholder="Tìm việc…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
          ) : null}
          <ul className="impl-plan-deps__list">
            {filtered.map((row) => (
              <li key={row._key}>
                <label className="impl-plan-deps__item">
                  <input
                    type="checkbox"
                    checked={value.includes(row._key)}
                    onChange={() => toggle(row._key)}
                  />
                  <span className="impl-plan-dep-chip impl-plan-dep-chip--ghost">{depCode(row)}</span>
                  <span className="impl-plan-deps__label">{row.title || 'Việc'}</span>
                </label>
              </li>
            ))}
            {!filtered.length ? <li className="impl-plan-deps__empty">Không có việc khác</li> : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}