'use client';

import { useMemo, useState } from 'react';
import {
  createExecutionItem,
  deleteExecutionItem,
  fmtDate,
  fmtDateTime,
  fmtVnd,
  formatViInput,
  parseViAmount,
  patchExecutionItem,
  toLocalInput,
  type MxBundle,
  type MxItem,
  type MxItemKind,
  type MxTask,
} from '@/lib/crm/execution-api';
import { GroupedBlocks } from './execution-groups';
import { Empty, Panel, Pill, ReviewPill, StaffingNote, staffingCaption } from './mx-ui';

export type MxRun = (fn: () => Promise<MxBundle>, okMsg?: string) => Promise<boolean>;

type TabProps = {
  bundle: MxBundle;
  token: string;
  run: MxRun;
  onSubmitFor: (item: MxItem) => void;
  onException?: (task: MxTask) => void;
};

const STATUS_TONE: Record<string, 'ok' | 'done' | 'warn' | 'alert' | 'late' | 'review' | 'muted'> = {
  planned: 'muted',
  in_progress: 'warn',
  submitted: 'review',
  approved: 'done',
  returned: 'late',
  published: 'done',
  running: 'ok',
  paused: 'alert',
  done: 'done',
};

function num(v: unknown): number | null {
  return parseViAmount(v);
}

function sourceLabel(source: string, channel?: string): string {
  if (source === 'mp04') return 'Từ MP 04';
  if (source === 'mp05') return channel ? `Từ MP 05 · ${channel}` : 'Từ MP 05';
  if (source === 'mp06') return 'Mục tiêu từ MP 06';
  if (source === 'mp07') return 'Từ Marketing Plan';
  if (source === 'quote') return 'Từ báo giá';
  if (source === 'production') return 'Từ lịch sản xuất';
  return '';
}

function txt(v: unknown): string {
  return v == null ? '' : String(v);
}

function ActualNote({ actual }: { actual?: { fallback: boolean; source_label: string } | null }) {
  if (!actual?.source_label) return null;
  return <div className={actual.fallback ? 'mxw-fallback' : 'mxw-lock'}>{actual.source_label}</div>;
}

function FileNotes({ files }: { files?: MxItem['files'] }) {
  if (!files?.length) return null;
  return (
    <div>
      {files.map((f, i) => (
        <div key={`${f.file_name}-${i}`} className="mxw-lock">
          {f.file_name} · {f.status_label} · {fmtDateTime(f.submitted_at)} · {f.source_label}
        </div>
      ))}
    </div>
  );
}

function lockedNumber(actual?: { fallback: boolean; value: number | string | null } | null): number | null {
  if (!actual || actual.fallback || actual.value == null || actual.value === '') return null;
  const n = Number(actual.value);
  return Number.isFinite(n) ? n : null;
}

function matchedTask(bundle: MxBundle, item: MxItem): MxTask | null {
  const id = item.staffing?.task_id;
  if (!id) return null;
  return bundle.tasks.find((t) => t.id === id) ?? null;
}

function AssigneeReadout({
  bundle,
  item,
  canEdit,
  onException,
}: {
  bundle: MxBundle;
  item: MxItem;
  canEdit: boolean;
  onException?: (task: MxTask) => void;
}) {
  const task = matchedTask(bundle, item);
  return (
    <div className="mxw-assignee">
      <StaffingNote staffing={item.staffing} assigneeName={item.assignee_name} planHref={bundle.plan?.href} />
      {canEdit && task && task.status !== 'HOAN_THANH' && onException ? (
        <button type="button" className="mxw-btn mxw-btn--sm mxw-btn--ghost" onClick={() => onException(task)}>
          Đề xuất thay đổi
        </button>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Brief definitions                                                   */
/* ------------------------------------------------------------------ */

type BriefCol = { key: string; title: string; fields: Array<{ key: string; label: string; multi?: boolean }> };

const CONTENT_BRIEF: BriefCol[] = [
  {
    key: 'content',
    title: 'Brief Content',
    fields: [
      { key: 'objective', label: 'Mục tiêu bài' },
      { key: 'audience', label: 'Đối tượng' },
      { key: 'key_message', label: 'Thông điệp chính', multi: true },
      { key: 'outline', label: 'Dàn ý / nội dung chính', multi: true },
      { key: 'cta', label: 'CTA' },
      { key: 'references', label: 'Tài liệu tham khảo / link' },
    ],
  },
  {
    key: 'design',
    title: 'Brief Thiết kế',
    fields: [
      { key: 'format_size', label: 'Định dạng & kích thước' },
      { key: 'visual_direction', label: 'Định hướng hình ảnh / moodboard', multi: true },
      { key: 'text_on_design', label: 'Chữ trên thiết kế', multi: true },
      { key: 'brand_rules', label: 'Quy chuẩn thương hiệu' },
      { key: 'design_deadline', label: 'Hạn bàn giao thiết kế' },
      { key: 'references', label: 'Mẫu tham khảo / link' },
    ],
  },
];

const MEDIA_BRIEF: BriefCol[] = [
  {
    key: 'direction',
    title: 'Định hướng & kịch bản',
    fields: [
      { key: 'objective', label: 'Mục tiêu video' },
      { key: 'concept', label: 'Concept / ý tưởng', multi: true },
      { key: 'script', label: 'Kịch bản / storyboard', multi: true },
      { key: 'talent', label: 'Diễn viên / KOL' },
    ],
  },
  {
    key: 'shoot',
    title: 'Quay & sản xuất',
    fields: [
      { key: 'location', label: 'Địa điểm' },
      { key: 'schedule', label: 'Lịch quay' },
      { key: 'equipment', label: 'Thiết bị / ekip', multi: true },
      { key: 'shot_list', label: 'Shot list', multi: true },
    ],
  },
  {
    key: 'edit',
    title: 'Dựng & bàn giao',
    fields: [
      { key: 'edit_notes', label: 'Yêu cầu dựng', multi: true },
      { key: 'outputs', label: 'Tỉ lệ / phiên bản xuất' },
      { key: 'music_sub', label: 'Nhạc / phụ đề' },
      { key: 'handoff', label: 'Bàn giao (link, định dạng)' },
    ],
  },
];

function BriefEditor({
  item,
  cols,
  canEdit,
  run,
  token,
  label,
}: {
  item: MxItem;
  cols: BriefCol[];
  canEdit: boolean;
  run: MxRun;
  token: string;
  label: string;
}) {
  const [draft, setDraft] = useState<Record<string, Record<string, string>>>(() => {
    const out: Record<string, Record<string, string>> = {};
    for (const c of cols) out[c.key] = { ...(item.brief?.[c.key] ?? {}) };
    return out;
  });
  const [dirty, setDirty] = useState(false);
  const filled = cols.reduce((s, c) => s + c.fields.filter((f) => (draft[c.key]?.[f.key] ?? '').trim()).length, 0);
  const total = cols.reduce((s, c) => s + c.fields.length, 0);
  return (
    <div style={{ marginTop: 16 }}>
      <div className="mxw-panel__head" style={{ marginBottom: 10 }}>
        <div>
          <h3 className="mxw-panel__title" style={{ fontSize: 15 }}>
            <span className="mxw-panel__num">{label}</span>
            Brief · {item.code} — {item.title}
          </h3>
          <p className="mxw-panel__sub">
            Đã điền {filled}/{total} trường · {staffingCaption(item.staffing, item.assignee_name)}
          </p>
        </div>
        {canEdit ? (
          <div className="mxw-head__actions">
            <button
              type="button"
              className="mxw-btn mxw-btn--primary mxw-btn--sm"
              disabled={!dirty}
              onClick={() =>
                void run(() => patchExecutionItem(token, item.id, { brief: draft }), 'Đã lưu brief').then((ok) => ok && setDirty(false))
              }
            >
              Lưu brief
            </button>
          </div>
        ) : null}
      </div>
      <div className={cols.length === 3 ? 'mxw-grid3' : 'mxw-grid2'}>
        {cols.map((c) => (
          <div key={c.key} className="mxw-brief">
            <div className="mxw-brief__head">
              <span>{c.title}</span>
              <span className="mxw-note">{c.fields.filter((f) => (draft[c.key]?.[f.key] ?? '').trim()).length}/{c.fields.length}</span>
            </div>
            <div className="mxw-brief__body">
              {c.fields.map((f) => {
                const v = draft[c.key]?.[f.key] ?? '';
                const set = (val: string) => {
                  setDraft((d) => ({ ...d, [c.key]: { ...(d[c.key] ?? {}), [f.key]: val } }));
                  setDirty(true);
                };
                return (
                  <label key={f.key} className="mxw-field">
                    {f.label}
                    {f.multi ? (
                      <textarea className="mxw-textarea" value={v} disabled={!canEdit} onChange={(e) => set(e.target.value)} placeholder="Chưa có dữ liệu" />
                    ) : (
                      <input className="mxw-input" value={v} disabled={!canEdit} onChange={(e) => set(e.target.value)} placeholder="Chưa có dữ liệu" />
                    )}
                  </label>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Add item form                                                       */
/* ------------------------------------------------------------------ */

function AddItemForm({
  kind,
  bundle,
  token,
  run,
  onDone,
}: {
  kind: MxItemKind;
  bundle: MxBundle;
  token: string;
  run: MxRun;
  onDone: () => void;
}) {
  const [title, setTitle] = useState('');
  const [channel, setChannel] = useState('');
  const [otherChannel, setOtherChannel] = useState(false);
  const [format, setFormat] = useState('');
  const [due, setDue] = useState('');
  const [publish, setPublish] = useState('');
  const [budget, setBudget] = useState('');
  const [target, setTarget] = useState('');
  const titleLabel = kind === 'ads' ? 'Tên chiến dịch' : kind === 'crm' ? 'Chỉ số / giai đoạn' : kind === 'media' ? 'Tên video / media' : 'Tên bài / chủ đề';
  async function submit() {
    const body: Record<string, unknown> = { kind, title, channel, format, due_date: due || null };
    if (kind === 'content' || kind === 'media') body.publish_at = publish || null;
    if (kind === 'ads') body.data = { budget_vnd: parseViAmount(budget) ?? 0, spend_vnd: 0 };
    if (kind === 'crm') body.data = { target };
    const ok = await run(() => createExecutionItem(token, bundle.lead.id, body), 'Đã thêm');
    if (ok) onDone();
  }
  return (
    <div className="mxw-inline-form">
      <div className="mxw-form-grid">
        <label className="mxw-field" style={{ gridColumn: 'span 2' }}>
          {titleLabel} *
          <input className="mxw-input" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        {kind !== 'crm' ? (
          <label className="mxw-field">
            Kênh
            <select
              className="mxw-select"
              value={otherChannel ? '__other__' : channel}
              onChange={(e) => {
                if (e.target.value === '__other__') {
                  setOtherChannel(true);
                  setChannel('');
                } else {
                  setOtherChannel(false);
                  setChannel(e.target.value);
                }
              }}
            >
              <option value="">Chọn kênh</option>
              {(bundle.plan_channels ?? []).map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
              <option value="__other__">Khác</option>
            </select>
            {otherChannel ? <input className="mxw-input" value={channel} onChange={(e) => setChannel(e.target.value)} placeholder="Kênh" /> : null}
          </label>
        ) : null}
        {kind === 'content' || kind === 'media' ? (
          <label className="mxw-field">
            Định dạng
            <input className="mxw-input" value={format} onChange={(e) => setFormat(e.target.value)} placeholder="Carousel, Reels 9:16…" />
          </label>
        ) : null}
        <label className="mxw-field">
          Hạn hoàn thành
          <input className="mxw-input" type="date" value={due} onChange={(e) => setDue(e.target.value)} />
        </label>
        {kind === 'content' || kind === 'media' ? (
          <label className="mxw-field">
            Lịch đăng dự kiến
            <input className="mxw-input" type="datetime-local" value={publish} onChange={(e) => setPublish(e.target.value)} />
          </label>
        ) : null}
        {kind === 'ads' ? (
          <label className="mxw-field">
            Ngân sách (đ)
            <input
              className="mxw-input"
              inputMode="numeric"
              value={budget}
              placeholder="0"
              onChange={(e) => setBudget(e.target.value)}
              onBlur={() => {
                const n = parseViAmount(budget);
                if (n != null) setBudget(formatViInput(n));
              }}
            />
          </label>
        ) : null}
        {kind === 'crm' ? (
          <label className="mxw-field">
            Mục tiêu
            <input className="mxw-input" inputMode="numeric" value={target} onChange={(e) => setTarget(e.target.value)} />
          </label>
        ) : null}
      </div>
      <div className="mxw-actions" style={{ marginTop: 10 }}>
        <button type="button" className="mxw-btn mxw-btn--sm" onClick={onDone}>
          Hủy
        </button>
        <button type="button" className="mxw-btn mxw-btn--primary mxw-btn--sm" disabled={!title.trim()} onClick={() => void submit()}>
          Thêm
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 04 / 05 — production tabs                                           */
/* ------------------------------------------------------------------ */

export function ProductionTab({ bundle, token, run, onSubmitFor, onException, kind }: TabProps & { kind: 'content' | 'media' }) {
  const items = bundle.items[kind];
  const canEdit = bundle.viewer.can_edit;
  const [selected, setSelected] = useState<number | null>(items[0]?.id ?? null);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const list = items.filter((i) => !q || `${i.title} ${i.code} ${i.assignee_name} ${(i.staffing?.group_people ?? []).map((p) => p.name).join(' ')} ${i.channel}`.toLowerCase().includes(q));
  const sel = items.find((i) => i.id === selected) ?? null;
  const isContent = kind === 'content';
  const approved = list.filter((i) => i.review_status === 'approved').length;
  const pending = list.filter((i) => i.review_status === 'pending').length;
  return (
    <Panel
      num={isContent ? '04' : '05'}
      title={isContent ? 'Sản xuất nội dung' : 'Sản xuất Media / Video'}
      actions={
        <>
          <Pill tone="muted" plain>{list.length} hạng mục</Pill>
          <Pill tone="review">{pending} chờ duyệt</Pill>
          <Pill tone="done">{approved} đã duyệt</Pill>
          {canEdit && !adding ? (
            <button type="button" className="mxw-btn mxw-btn--primary mxw-btn--sm" onClick={() => setAdding(true)}>
              + Thêm {isContent ? 'bài' : 'video'}
            </button>
          ) : null}
        </>
      }
    >
      {adding ? <AddItemForm kind={kind} bundle={bundle} token={token} run={run} onDone={() => setAdding(false)} /> : null}
      {list.length ? (
        <>
        <div className="mxw-filters">
          <input className="mxw-input mxw-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Tìm tên, mã, nhân sự" />
        </div>
        <GroupedBlocks
          key={q}
          rows={list}
          groupKey={(it) => it.group_code || (isContent ? 'CS' : 'VID')}
          groupLabel={(it, key) => bundle.groups.find((g) => g.code === key)?.name || it.group_code || key}
          flags={(it) => ({
            active: it.status === 'in_progress',
            overdue: Boolean(it.due_date && it.due_date < new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10) && !['done', 'published', 'approved'].includes(it.status)),
            review: it.review_status === 'pending' || it.status === 'submitted',
          })}
          render={(slice) => (
        <div className="mxw-table-wrap">
          <table className="mxw-table mxw-table--wide">
            <thead>
              <tr>
                <th>Mã</th>
                <th>{isContent ? 'Bài / chủ đề' : 'Video / media'}</th>
                <th>{isContent ? 'Pillar' : 'Giai đoạn'}</th>
                <th>Kênh · định dạng</th>
                <th>Nhân sự</th>
                <th>Hạn</th>
                <th>Lịch đăng</th>
                <th>Trạng thái</th>
                <th>Phê duyệt</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {slice.map((it) => (
                <tr key={it.id} className={it.id === selected ? 'mxw-row-selected' : ''} onClick={() => setSelected(it.id)} style={{ cursor: 'pointer' }}>
                  <td className="code">{it.code}</td>
                  <td className="col-title">
                    <b>{it.title}</b>
                    {sourceLabel(txt(it.data.source)) ? <div className="mxw-lock">🔒 {sourceLabel(txt(it.data.source))}</div> : null}
                    <FileNotes files={it.files} />
                    {txt(it.data.hook) ? <div className="mxw-note">Hook: {txt(it.data.hook)}</div> : null}
                  </td>
                  <td>{isContent ? txt(it.data.pillar) || '—' : txt(it.data.stage) || '—'}</td>
                  <td>
                    {it.channel || '—'}
                    {it.format ? <div className="mxw-note">{it.format}</div> : null}
                  </td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <AssigneeReadout bundle={bundle} item={it} canEdit={canEdit} onException={onException} />
                  </td>
                  <td onClick={(e) => e.stopPropagation()}>
                    {it.staffing?.due_locked || !canEdit ? (
                      <>
                        {fmtDate(it.staffing?.due_locked ? it.staffing.deadline : it.due_date)}
                        {it.staffing?.due_locked ? <div className="mxw-lock">Từ Marketing Plan</div> : null}
                      </>
                    ) : (
                      <input
                        className="mxw-input"
                        type="date"
                        defaultValue={it.due_date ?? ''}
                        onBlur={(e) => e.target.value !== (it.due_date ?? '') && void run(() => patchExecutionItem(token, it.id, { due_date: e.target.value || null }))}
                      />
                    )}
                  </td>
                  <td onClick={(e) => e.stopPropagation()}>
                    {it.actuals?.publish_at && !it.actuals.publish_at.fallback ? (
                      <>
                        {fmtDateTime(typeof it.actuals.publish_at.value === 'string' ? it.actuals.publish_at.value : it.publish_at)}
                        <ActualNote actual={it.actuals.publish_at} />
                      </>
                    ) : canEdit ? (
                      <>
                        <input
                          className="mxw-input mxw-input--fallback"
                          type="datetime-local"
                          defaultValue={toLocalInput(it.publish_at)}
                          onBlur={(e) =>
                            e.target.value !== toLocalInput(it.publish_at) &&
                            void run(() => patchExecutionItem(token, it.id, { publish_at: e.target.value || null }), 'Đã cập nhật lịch đăng')
                          }
                        />
                        <ActualNote actual={it.actuals?.publish_at} />
                      </>
                    ) : (
                      <>
                        {fmtDateTime(it.publish_at)}
                        <ActualNote actual={it.actuals?.publish_at} />
                      </>
                    )}
                  </td>
                  <td>
                    <Pill tone={STATUS_TONE[it.status] ?? 'muted'}>{it.status_label}</Pill>
                  </td>
                  <td>
                    <ReviewPill status={it.review_status} label={it.review_label} />
                    {it.latest_version ? <div className="mxw-note">v{it.latest_version}</div> : null}
                  </td>
                  <td onClick={(e) => e.stopPropagation()} style={{ whiteSpace: 'nowrap' }}>
                    {canEdit && it.review_status !== 'pending' && it.review_status !== 'approved' ? (
                      <button type="button" className="mxw-btn mxw-btn--sm" onClick={() => onSubmitFor(it)}>
                        Nộp duyệt
                      </button>
                    ) : null}
                    {canEdit && !it.latest_version ? (
                      <button
                        type="button"
                        className="mxw-btn mxw-btn--sm mxw-btn--ghost mxw-btn--danger"
                        title="Xóa"
                        onClick={() => window.confirm(`Xóa ${it.code}?`) && void run(() => deleteExecutionItem(token, it.id), 'Đã xóa')}
                      >
                        ✕
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
          )}
        />
        </>
      ) : (
        <Empty title={isContent ? 'Chưa có bài nội dung' : 'Chưa có video / media'} />
      )}
      {sel ? (
        <BriefEditor
          key={sel.id}
          item={sel}
          cols={isContent ? CONTENT_BRIEF : MEDIA_BRIEF}
          canEdit={canEdit}
          run={run}
          token={token}
          label={isContent ? '04A' : '05A'}
        />
      ) : null}
    </Panel>
  );
}

/* ------------------------------------------------------------------ */
/* 06 — publishing calendar                                            */
/* ------------------------------------------------------------------ */

export function CalendarTab({ bundle, token, run }: TabProps) {
  const canEdit = bundle.viewer.can_edit;
  const showMedia = bundle.modules?.media ?? bundle.items.media.length > 0;
  const calendar = showMedia ? bundle.calendar : bundle.calendar.filter((c) => c.kind !== 'media');
  const byDay = useMemo(() => {
    const map = new Map<string, MxBundle['calendar']>();
    for (const c of calendar) {
      const d = c.publish_at
        ? new Date(new Date(c.publish_at).getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10)
        : 'none';
      if (!map.has(d)) map.set(d, []);
      map.get(d)!.push(c);
    }
    return [...map.entries()];
  }, [calendar]);
  const all = [...bundle.items.content, ...(showMedia ? bundle.items.media : [])];
  const unscheduled = all.filter((i) => !i.publish_at);
  const ready = calendar.filter((c) => c.ready).length;
  return (
    <Panel
      num="06"
      title="Lịch đăng"
      actions={
        <>
          <Pill tone="done">{ready} sẵn sàng</Pill>
          <Pill tone="review">{Math.max(0, calendar.length - ready)} chờ duyệt</Pill>
          <Pill tone="muted" plain>{unscheduled.length} chưa xếp lịch</Pill>
        </>
      }
    >
      {byDay.length ? (
        <div className="mxw-cal">
          {byDay.map(([day, list]) => (
            <div key={day} className="mxw-cal__day">
              <div className="mxw-cal__date">
                {fmtDate(day)}
                <small>{new Date(`${day}T00:00:00+07:00`).toLocaleDateString('vi-VN', { weekday: 'long', timeZone: 'Asia/Ho_Chi_Minh' })}</small>
              </div>
              <div>
                {list.map((c) => {
                  const item = all.find((i) => i.id === c.item_id);
                  return (
                    <div key={c.item_id} className="mxw-cal__item">
                      <span>
                        <span className="code" style={{ fontFamily: 'ui-monospace, monospace', fontSize: 12, color: '#17692f', fontWeight: 600 }}>
                          {c.deliverable_code}
                        </span>{' '}
                        <b>{c.title}</b>
                        <span className="mxw-note">
                          {' '}
                          · {fmtDateTime(c.publish_at).split(' ').slice(-1)[0] || ''} · {c.channel || 'Chưa chọn kênh'}
                          {c.format ? ` · ${c.format}` : ''} · {c.assignee_name || (item ? staffingCaption(item.staffing, item.assignee_name) : 'Chưa giao trong Marketing Plan')}
                        </span>
                      </span>
                      <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                        {item?.status === 'published' ? (
                          <Pill tone="done">Đã đăng</Pill>
                        ) : c.ready ? (
                          <Pill tone="ok">Sẵn sàng đăng</Pill>
                        ) : (
                          <Pill tone="review">{c.review_label === 'Chưa nộp' ? 'Chưa nộp duyệt' : c.review_label}</Pill>
                        )}
                        {canEdit && c.ready && item && item.status !== 'published' ? (
                          <button
                            type="button"
                            className="mxw-btn mxw-btn--sm"
                            onClick={() => void run(() => patchExecutionItem(token, c.item_id, { status: 'published' }), 'Đã đánh dấu đã đăng')}
                          >
                            Đánh dấu đã đăng
                          </button>
                        ) : null}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <Empty title="Chưa có lịch đăng" />
      )}
      {unscheduled.length ? (
        <>
          <h3 className="mxw-subhead">Chưa xếp lịch ({unscheduled.length})</h3>
          <div className="mxw-filters">
            {unscheduled.map((i) => (
              <span key={i.id} className="mxw-chip" style={{ cursor: 'default' }}>
                {i.code} · {i.title}
              </span>
            ))}
          </div>
        </>
      ) : null}
    </Panel>
  );
}

/* ------------------------------------------------------------------ */
/* 07 — ads                                                            */
/* ------------------------------------------------------------------ */

export function AdsTab({ bundle, token, run, onException }: TabProps) {
  const items = bundle.items.ads;
  const canEdit = bundle.viewer.can_edit;
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const list = items.filter((i) => !q || `${i.title} ${i.code} ${i.channel} ${i.assignee_name} ${(i.staffing?.group_people ?? []).map((p) => p.name).join(' ')}`.toLowerCase().includes(q));
  const totals = list.reduce(
    (s, i) => {
      s.budget += num(i.data.budget_vnd) ?? 0;
      s.spend += lockedNumber(i.actuals?.spend) ?? num(i.data.spend_vnd) ?? 0;
      s.leads += lockedNumber(i.actuals?.leads) ?? num(i.data.leads) ?? 0;
      return s;
    },
    { budget: 0, spend: 0, leads: 0 },
  );
  const setData = (it: MxItem, key: string, raw: string) => {
    const numeric = key === 'budget_vnd' || key === 'spend_vnd' || key === 'leads';
    const next = numeric ? parseViAmount(raw) : raw;
    const cur = numeric ? num(it.data[key]) : txt(it.data[key]);
    if (next === cur || (next == null && (cur == null || cur === 0 || cur === ''))) return;
    const planned = num(it.data.budget_vnd) ?? 0;
    let confirm = false;
    if (key === 'spend_vnd' && typeof next === 'number' && next > planned) {
      if (!window.confirm(`Đã chi ${fmtVnd(next)} vượt ngân sách kế hoạch ${fmtVnd(planned)}. Lưu số này?`)) return;
      confirm = true;
    }
    void run(() => patchExecutionItem(token, it.id, { data: { [key]: next }, confirm_overspend: confirm }), 'Đã cập nhật');
  };
  return (
    <Panel
      num="07"
      title="Chạy quảng cáo"
      actions={
        <>
          <Pill tone="muted" plain>Ngân sách {fmtVnd(totals.budget)}</Pill>
          <Pill tone="ok" plain>Đã chi {fmtVnd(totals.spend)}</Pill>
          <Pill tone="muted" plain>{totals.leads} lead</Pill>
          {canEdit && !adding ? (
            <button type="button" className="mxw-btn mxw-btn--primary mxw-btn--sm" onClick={() => setAdding(true)}>
              + Thêm chiến dịch
            </button>
          ) : null}
        </>
      }
    >
      {adding ? <AddItemForm kind="ads" bundle={bundle} token={token} run={run} onDone={() => setAdding(false)} /> : null}
      {list.length ? (
        <>
        <div className="mxw-filters">
          <input className="mxw-input mxw-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Tìm tên, mã, nhân sự" />
        </div>
        <GroupedBlocks
          key={q}
          rows={list}
          groupKey={(it) => it.group_code || 'ADS'}
          groupLabel={(it, key) => bundle.groups.find((g) => g.code === key)?.name || key}
          flags={(it) => ({
            active: it.status === 'running' || it.status === 'in_progress',
            overdue: (num(it.data.budget_vnd) ?? 0) > 0 && (lockedNumber(it.actuals?.spend) ?? num(it.data.spend_vnd) ?? 0) > (num(it.data.budget_vnd) ?? 0),
            review: it.status === 'submitted',
          })}
          render={(slice) => (
        <div className="mxw-table-wrap">
          <table className="mxw-table">
            <thead>
              <tr>
                <th>Mã</th>
                <th>Chiến dịch</th>
                <th>Kênh</th>
                <th>Nhân sự</th>
                <th className="num">Ngân sách (đ)</th>
                <th className="num">Đã chi (đ)</th>
                <th className="num">Lead</th>
                <th className="num">CPL</th>
                <th>Trạng thái</th>
              </tr>
            </thead>
            <tbody>
              {slice.map((it) => {
                const budget = num(it.data.budget_vnd);
                const spendLocked = Boolean(it.actuals?.spend && !it.actuals.spend.fallback);
                const leadsLocked = Boolean(it.actuals?.leads && !it.actuals.leads.fallback);
                const spend = lockedNumber(it.actuals?.spend) ?? num(it.data.spend_vnd) ?? 0;
                const leads = leadsLocked ? lockedNumber(it.actuals?.leads) : num(it.data.leads);
                const cpl = leads && leads > 0 ? spend / leads : null;
                const burn = budget ? Math.round((spend / budget) * 100) : null;
                return (
                  <tr key={it.id}>
                    <td className="code">{it.code}</td>
                    <td>
                      <b>{it.title}</b>
                      {sourceLabel(txt(it.data.source), it.channel) ? <div className="mxw-lock">🔒 {sourceLabel(txt(it.data.source), it.channel)}</div> : null}
                      <FileNotes files={it.files} />
                      {txt(it.data.objective) ? <div className="mxw-note">Mục tiêu: {txt(it.data.objective)}</div> : null}
                    </td>
                    <td>{it.channel || '—'}</td>
                    <td>
                      <AssigneeReadout bundle={bundle} item={it} canEdit={canEdit} onException={onException} />
                    </td>
                    <td className="num">
                      {canEdit && txt(it.data.source) !== 'mp05' && txt(it.data.source) !== 'quote' ? (
                        <input className="mxw-input" style={{ textAlign: 'right' }} defaultValue={budget != null ? formatViInput(budget) : ''} onBlur={(e) => setData(it, 'budget_vnd', e.target.value)} />
                      ) : (
                        fmtVnd(budget)
                      )}
                    </td>
                    <td className="num">
                      {canEdit && !spendLocked ? (
                        <input className="mxw-input mxw-input--fallback" style={{ textAlign: 'right' }} defaultValue={num(it.data.spend_vnd) ? formatViInput(num(it.data.spend_vnd)) : ''} placeholder="—" onBlur={(e) => setData(it, 'spend_vnd', e.target.value)} />
                      ) : (
                        fmtVnd(spendLocked ? lockedNumber(it.actuals?.spend) : num(it.data.spend_vnd))
                      )}
                      <ActualNote actual={it.actuals?.spend} />
                      {burn != null && (spendLocked || num(it.data.spend_vnd)) ? (
                        <div className="mxw-note" style={{ color: burn > 100 ? '#b42318' : undefined }}>
                          {burn}% ngân sách
                        </div>
                      ) : null}
                    </td>
                    <td className="num">
                      {canEdit && !leadsLocked ? (
                        <input className="mxw-input mxw-input--fallback" style={{ textAlign: 'right', minWidth: 70 }} defaultValue={num(it.data.leads) != null ? formatViInput(num(it.data.leads)) : ''} placeholder="—" onBlur={(e) => setData(it, 'leads', e.target.value)} />
                      ) : (
                        leads ?? '—'
                      )}
                      <ActualNote actual={it.actuals?.leads} />
                    </td>
                    <td className="num">{cpl != null ? fmtVnd(cpl) : '—'}</td>
                    <td>
                      {canEdit ? (
                        <select className="mxw-select" value={it.status} onChange={(e) => void run(() => patchExecutionItem(token, it.id, { status: e.target.value }))}>
                          {['planned', 'running', 'paused', 'done'].map((s) => (
                            <option key={s} value={s}>
                              {bundle.item_status_labels[s] ?? s}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <Pill tone={STATUS_TONE[it.status] ?? 'muted'}>{it.status_label}</Pill>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
          )}
        />
        </>
      ) : (
        <Empty title="Chưa có chiến dịch" />
      )}
    </Panel>
  );
}

/* ------------------------------------------------------------------ */
/* 08 — CRM & conversion                                               */
/* ------------------------------------------------------------------ */

export function CrmTab({ bundle, token, run, onException }: TabProps) {
  const items = bundle.items.crm;
  const canEdit = bundle.viewer.can_edit;
  const [adding, setAdding] = useState(false);
  const mpCrm = (bundle.sections?.crm_conversion?.content ?? {}) as Record<string, unknown>;
  const setData = (it: MxItem, key: string, raw: string) => {
    if (raw === txt(it.data[key])) return;
    void run(() => patchExecutionItem(token, it.id, { data: { [key]: raw } }), 'Đã cập nhật');
  };
  return (
    <Panel
      num="08"
      title="CRM & Chuyển đổi"
      actions={
        canEdit && !adding ? (
          <button type="button" className="mxw-btn mxw-btn--primary mxw-btn--sm" onClick={() => setAdding(true)}>
            + Thêm chỉ số
          </button>
        ) : null
      }
    >
      {adding ? <AddItemForm kind="crm" bundle={bundle} token={token} run={run} onDone={() => setAdding(false)} /> : null}
      {items.length ? (
        <div className="mxw-table-wrap" style={{ marginTop: adding ? 12 : 0 }}>
          <table className="mxw-table">
            <thead>
              <tr>
                <th>Mã</th>
                <th>Chỉ số phễu</th>
                <th>Nhân sự</th>
                <th>Kỳ</th>
                <th className="num">Mục tiêu</th>
                <th className="num">Thực tế</th>
                <th className="num">Hợp lệ</th>
                <th className="num">Chuyển đổi</th>
                <th className="num">% đạt</th>
              </tr>
            </thead>
            <tbody>
              {items.map((it) => {
                const target = num(it.data.target);
                const actual = lockedNumber(it.actuals?.actual) ?? num(it.data.actual);
                const p = target && actual != null ? Math.round((actual / target) * 1000) / 10 : null;
                return (
                  <tr key={it.id}>
                    <td className="code">{it.code}</td>
                    <td>
                      <b>{it.title}</b>
                      {txt(it.data.source) === 'mp06' ? <div className="mxw-lock">🔒 {sourceLabel('mp06')}</div> : null}
                      <FileNotes files={it.files} />
                    </td>
                    <td>
                      <AssigneeReadout bundle={bundle} item={it} canEdit={canEdit} onException={onException} />
                    </td>
                    <td>
                      {canEdit ? (
                        <input className="mxw-input" defaultValue={txt(it.data.period)} placeholder="VD: T1" onBlur={(e) => setData(it, 'period', e.target.value)} />
                      ) : (
                        txt(it.data.period) || '—'
                      )}
                    </td>
                    <td className="num">{target ?? '—'}</td>
                    {(['actual', 'qualified', 'converted'] as const).map((k) => {
                      const sourced = k === 'actual' ? it.actuals?.actual : k === 'converted' ? it.actuals?.converted : null;
                      const locked = Boolean(sourced && !sourced.fallback);
                      const shown = locked && typeof sourced?.value === 'number' ? sourced.value : num(it.data[k]);
                      return (
                        <td key={k} className="num">
                          {canEdit && !locked ? (
                            <input
                              className={k === 'qualified' ? 'mxw-input' : 'mxw-input mxw-input--fallback'}
                              style={{ textAlign: 'right', minWidth: 70 }}
                              defaultValue={txt(it.data[k])}
                              placeholder="—"
                              onBlur={(e) => setData(it, k, e.target.value)}
                            />
                          ) : (
                            shown ?? '—'
                          )}
                          {k !== 'qualified' ? <ActualNote actual={sourced} /> : null}
                        </td>
                      );
                    })}
                    <td className="num">{p != null ? <Pill tone={p >= 100 ? 'done' : p >= 70 ? 'ok' : 'warn'}>{p}%</Pill> : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty title="Chưa có chỉ số CRM" />
      )}
      {bundle.crm_info && (bundle.crm_info.cpl != null || bundle.crm_info.sla || bundle.crm_info.sources) ? (
        <dl className="mxw-kv">
          {bundle.crm_info.cpl != null ? (
            <>
              <dt>CPL mục tiêu</dt>
              <dd>{bundle.crm_info.cpl.toLocaleString('vi-VN')}</dd>
            </>
          ) : null}
          {bundle.crm_info.sources ? (
            <>
              <dt>Nguồn lead</dt>
              <dd>{bundle.crm_info.sources}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {(['lead_rules', 'sla', 'alert_conditions', 'care_process', 'integrations'] as const).some((k) => txt(mpCrm[k]).trim()) ? (
        <>
          <h3 className="mxw-subhead">Quy trình từ Marketing Plan (mục 06)</h3>
          <dl className="mxw-kv">
            {(
              [
                ['lead_rules', 'Quy tắc lead hợp lệ'],
                ['sla', 'SLA xử lý Lead'],
                ['alert_conditions', 'Điều kiện cảnh báo'],
                ['care_process', 'Quy trình chăm sóc'],
                ['integrations', 'Tích hợp'],
              ] as const
            )
              .filter(([k]) => txt(mpCrm[k]).trim())
              .map(([k, label]) => (
                <div key={k} style={{ display: 'contents' }}>
                  <dt>{label}</dt>
                  <dd>{txt(mpCrm[k])}</dd>
                </div>
              ))}
          </dl>
        </>
      ) : null}
    </Panel>
  );
}
