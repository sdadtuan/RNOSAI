'use client';

import { FormEvent, useEffect, useState, type ReactNode } from 'react';
import { Button, Card, Chip, Input, Table } from '@rnosai/ui';
import { getAccessToken, getStoredUser, type StoredStaffUser } from '@/lib/auth';
import { META_API_BASE } from '@/lib/meta/api';
import { canApproveMetaAgent } from '@/lib/meta-agent/caps';
import { AuditFullPanel } from './AuditFullPanel';
import { MetaAgentPageShell } from './MetaAgentPageShell';

type Row = Record<string, unknown> & { id: string; status: string; created_by: string };
const vi = new Intl.NumberFormat('vi-VN');

function formatMoney(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(raw)) return raw;
  return vi.format(Number(raw));
}

function formatPercent(value: unknown): string {
  if (value === null || value === undefined || value === '' || value === 'không có dữ liệu') return 'không có dữ liệu';
  const raw = String(value).trim().replace('%', '');
  if (!/^-?\d+(\.\d+)?$/.test(raw)) return String(value);
  return `${vi.format(Number(raw))}%`;
}

function tone(status: string): string {
  if (status === 'đã duyệt' || status === 'đã xác nhận' || status === 'bật') return 'maa-badge--ok';
  if (status === 'từ chối' || status === 'Critical') return 'meta-badge--error';
  if (status === 'High' || status === 'Medium') return 'meta-badge--warn';
  return 'maa-badge--info';
}

export function StatusChip({ value }: { value: string }) {
  return <Chip className={tone(value)} type="button">{value || 'không có dữ liệu'}</Chip>;
}

function useRows(screen: string) {
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState('');
  const [fieldError, setFieldError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setUser(getStoredUser());
  }, []);

  /** Only the staff session. Tenant, client, actor and caps are decided by the server. */
  function headers(): HeadersInit {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${getAccessToken() ?? ''}` };
  }

  async function readBody(response: Response): Promise<Record<string, unknown>> {
    try {
      return (await response.json()) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  async function load() {
    if (!user) return;
    setLoading(true);
    let response: Response;
    try {
      response = await fetch(`${META_API_BASE}/api/v1/meta-studio/${screen}`, { headers: headers() });
    } catch {
      setError('Không kết nối được máy chủ.');
      setRows([]);
      setLoading(false);
      return;
    }
    const body = (await readBody(response)) as { message?: string; rows?: Row[] };
    if (!response.ok) {
      setError(body.message || 'Lỗi API.');
      setRows([]);
    } else {
      setError('');
      setRows(body.rows || []);
    }
    setLoading(false);
  }

  useEffect(() => {
    if (user) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  async function send(path: string, payload: Record<string, unknown>) {
    const response = await fetch(`${META_API_BASE}/api/v1/meta-studio/${path}`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(payload),
    });
    const body = (await readBody(response)) as { field?: string; error?: string; message?: string };
    if (!response.ok) {
      setFieldError(body.field ? `Cần nhập ${body.field}.` : body.error === 'creator_cannot_approve' ? 'Người tạo không tự duyệt được.' : body.message || 'Không lưu được.');
      return false;
    }
    setFieldError('');
    await load();
    return true;
  }

  const canDecide = (row: Row) =>
    canApproveMetaAgent(user) && row.created_by !== user?.id && !['đã duyệt', 'từ chối', 'đã xác nhận'].includes(row.status);

  return { user, rows, error, fieldError, setFieldError, loading, send, canDecide };
}

function Shell({ title, subtitle, children }: { title: string; subtitle: string; children: ReactNode }) {
  return (
    <MetaAgentPageShell title={title} subtitle={subtitle}>
      {children}
    </MetaAgentPageShell>
  );
}

function Field({ id, label, value, onChange, error }: { id: string; label: string; value: string; onChange: (value: string) => void; error?: string }) {
  return (
    <div className="maa-field">
      <label className="form-label" htmlFor={id}>{label}</label>
      <Input id={id} aria-label={label} value={value} error={Boolean(error)} onChange={(event) => onChange(event.target.value)} />
      {error ? <p className="error" role="alert">{error}</p> : null}
    </div>
  );
}

export function KpiScreen() {
  const state = useRows('kpi');
  const [target, setTarget] = useState('');
  const [editing, setEditing] = useState('');
  return (
    <Shell title="Mục tiêu KPI" subtitle="Chỉ số, mục tiêu, đơn vị, khách và campaign">
      {state.loading ? <p>Đang tải…</p> : null}
      {state.error ? <p className="error" role="alert">{state.error}</p> : null}
      {!state.loading && state.rows.length === 0 ? <p>không có dữ liệu</p> : null}
      <div className="data-table-wrap">
        <Table className="data-table">
          <thead>
            <tr><th>Chỉ số</th><th>Mục tiêu</th><th>Đơn vị</th><th>Khách</th><th>Campaign</th><th>Trạng thái</th><th></th></tr>
          </thead>
          <tbody>
            {state.rows.map((row) => (
              <tr key={row.id}>
                <td>{String(row.metric)}</td>
                <td>{formatMoney(row.target)} {String(row.unit)}</td>
                <td>{String(row.unit)}</td>
                <td>{String(row.client)}</td>
                <td>{String(row.campaign)}</td>
                <td><StatusChip value={row.status} /></td>
                <td>{row.status !== 'đã duyệt' ? <Button size="sm" variant="secondary" onClick={() => setEditing(row.id)}>Sửa</Button> : null}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      {editing ? (
        <Card>
          <form onSubmit={(event: FormEvent) => {
            event.preventDefault();
            if (!target.trim()) {
              state.setFieldError('Cần nhập mục tiêu.');
              return;
            }
            void state.send('kpi', { action: 'save', id: editing, fields: { target } }).then((ok) => { if (ok) { setEditing(''); setTarget(''); } });
          }}>
            <Field id="kpi-target" label="Mục tiêu" value={target} onChange={setTarget} error={state.fieldError} />
            <Button type="submit" size="sm">Lưu</Button>
          </form>
        </Card>
      ) : null}
    </Shell>
  );
}

export function NotifyScreen() {
  const state = useRows('notify');
  return (
    <Shell title="Thông báo và đồng ý Zalo" subtitle="Kênh, mức độ và consent">
      {state.loading ? <p>Đang tải…</p> : null}
      {state.error ? <p className="error" role="alert">{state.error}</p> : null}
      {!state.loading && state.rows.length === 0 ? <p>không có dữ liệu</p> : null}
      <div className="data-table-wrap">
        <Table className="data-table">
          <thead><tr><th>Kênh</th><th>Mức độ</th><th>Consent Zalo</th><th></th></tr></thead>
          <tbody>
            {state.rows.map((row) => (
              <tr key={row.id}>
                <td>{String(row.channel)}</td>
                <td><StatusChip value={String(row.level)} /></td>
                <td><StatusChip value={String(row.zalo_consent)} /></td>
                <td><Button size="sm" variant="secondary" onClick={() => void state.send('notify', { action: 'toggle', id: row.id })}>Bật hoặc tắt</Button></td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
    </Shell>
  );
}

export function DigestScreen() {
  const state = useRows('digest');
  return (
    <Shell title="Báo cáo ngày và tuần" subtitle="Kỳ, chỉ số và trạng thái verifier">
      {state.loading ? <p>Đang tải…</p> : null}
      {state.error ? <p className="error" role="alert">{state.error}</p> : null}
      {!state.loading && state.rows.length === 0 ? <p>không có dữ liệu</p> : null}
      <div className="data-table-wrap">
        <Table className="data-table">
          <thead><tr><th>Kỳ</th><th>Chỉ số</th><th>Giá trị</th><th>Verifier</th></tr></thead>
          <tbody>
            {state.rows.map((row) => (
              <tr key={row.id}><td>{String(row.period)}</td><td>{String(row.metric)}</td><td>{String(row.value)}</td><td>{String(row.verifier)}</td></tr>
            ))}
          </tbody>
        </Table>
      </div>
    </Shell>
  );
}

export function AuditScreen() {
  const state = useRows('audit');
  return (
    <Shell title="Audit chiến dịch" subtitle="Mã AUD, mức độ, đối tượng và mô tả">
      {state.loading ? <p>Đang tải…</p> : null}
      {state.error ? <p className="error" role="alert">{state.error}</p> : null}
      {!state.loading && state.rows.length === 0 ? <p>không có dữ liệu</p> : null}
      <div className="data-table-wrap">
        <Table className="data-table">
          <thead><tr><th>Mã</th><th>Mức độ</th><th>Đối tượng</th><th>Mô tả</th></tr></thead>
          <tbody>
            {state.rows.map((row) => (
              <tr key={row.id}><td>{String(row.code)}</td><td><StatusChip value={String(row.severity)} /></td><td>{String(row.object)}</td><td>{String(row.description)}</td></tr>
            ))}
          </tbody>
        </Table>
      </div>
      <AuditFullPanel />
    </Shell>
  );
}

export function HealthScreen() {
  const state = useRows('health');
  return (
    <Shell title="Sức khoẻ tài khoản" subtitle="Điểm, mã lỗi Phụ lục E và checklist">
      {state.loading ? <p>Đang tải…</p> : null}
      {state.error ? <p className="error" role="alert">{state.error}</p> : null}
      {!state.loading && state.rows.length === 0 ? <p>không có dữ liệu</p> : null}
      <div className="data-table-wrap">
        <Table className="data-table">
          <thead><tr><th>Điểm</th><th>Mã lỗi</th><th>Tên</th><th>Checklist</th><th>Trạng thái</th><th></th></tr></thead>
          <tbody>
            {state.rows.map((row) => (
              <tr key={row.id}>
                <td>{String(row.score)}</td>
                <td>{String(row.error_code)}</td>
                <td>{String(row.error_name)}</td>
                <td>{String(row.checklist)}</td>
                <td><StatusChip value={String(row.checklist_status || row.status)} /></td>
                <td>{row.status !== 'đã xác nhận' ? <Button size="sm" onClick={() => void state.send('health', { action: 'confirm', id: row.id })}>Xác nhận</Button> : null}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
    </Shell>
  );
}

export function SeasonScreen() {
  const season = useRows('season');
  const handoff = useRows('handoff');
  const [name, setName] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  return (
    <Shell title="Lịch mùa vụ và handoff" subtitle="Đợt riêng và bàn giao khi lỗi lặp">
      <Card>
        <h2>Mùa vụ</h2>
        {season.loading ? <p>Đang tải…</p> : null}
        {season.error ? <p className="error" role="alert">{season.error}</p> : null}
        {!season.loading && season.rows.length === 0 ? <p>không có dữ liệu</p> : null}
        <div className="data-table-wrap">
          <Table className="data-table">
            <thead><tr><th>Tên</th><th>Bắt đầu</th><th>Kết thúc</th><th>Ghi chú</th></tr></thead>
            <tbody>{season.rows.map((row) => <tr key={row.id}><td>{String(row.name)}</td><td>{String(row.start)}</td><td>{String(row.end)}</td><td>{String(row.note)}</td></tr>)}</tbody>
          </Table>
        </div>
        <form onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (!name.trim() || !start.trim() || !end.trim()) {
            season.setFieldError('Cần nhập tên, ngày bắt đầu và ngày kết thúc.');
            return;
          }
          void season.send('season', { action: 'create', fields: { name, start, end, note: 'lịch riêng' } });
        }}>
          <Field id="season-name" label="Tên đợt" value={name} onChange={setName} error={season.fieldError} />
          <Field id="season-start" label="Ngày bắt đầu" value={start} onChange={setStart} />
          <Field id="season-end" label="Ngày kết thúc" value={end} onChange={setEnd} />
          <Button type="submit" size="sm">Lưu</Button>
        </form>
      </Card>
      <Card>
        <h2>Handoff</h2>
        {handoff.error ? <p className="error" role="alert">{handoff.error}</p> : null}
        {!handoff.loading && handoff.rows.length === 0 ? <p>không có dữ liệu</p> : null}
        <div className="data-table-wrap">
          <Table className="data-table">
            <thead><tr><th>Lý do</th><th>Người nhận</th><th>Trạng thái</th><th></th></tr></thead>
            <tbody>
              {handoff.rows.map((row) => (
                <tr key={row.id}>
                  <td>{String(row.reason)}</td>
                  <td>{String(row.owner)}</td>
                  <td><StatusChip value={String(row.status)} /></td>
                  <td>{row.status !== 'đang mở' ? <Button size="sm" onClick={() => void handoff.send('handoff', { action: 'open', id: row.id })}>Mở</Button> : null}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      </Card>
    </Shell>
  );
}

export function SignalScreen() {
  const state = useRows('signal');
  return (
    <Shell title="Chất lượng tín hiệu" subtitle="EMQ, khóa khớp và độ phủ. Không phải EMQ của Meta khi nguồn là nội bộ">
      {state.loading ? <p>Đang tải…</p> : null}
      {state.error ? <p className="error" role="alert">{state.error}</p> : null}
      {!state.loading && state.rows.length === 0 ? <p>không có dữ liệu</p> : null}
      <div className="maa-note">
        <Chip className="maa-badge--info" type="button">chỉ số nội bộ, không phải EMQ của Meta</Chip>
        <Chip className="meta-badge--warn" type="button">chưa đặt ngưỡng</Chip>
      </div>
      <div className="data-table-wrap">
        <Table className="data-table">
          <thead><tr><th>Dataset</th><th>Sự kiện</th><th>EMQ</th><th>Email khớp</th><th>Điện thoại khớp</th><th>Độ phủ</th><th>Nguồn</th><th>Tham số</th></tr></thead>
          <tbody>
            {state.rows.map((row) => (
              <tr key={row.id}>
                <td>{String(row.dataset)}</td>
                <td>{String(row.event)}</td>
                <td>{formatPercent(row.emq)}</td>
                <td>{formatPercent(row.match_email_pct)}</td>
                <td>{formatPercent(row.match_phone_pct)}</td>
                <td>{formatPercent(row.coverage)}</td>
                <td>{String(row.source)}</td>
                <td>{row.param_check ? String(row.param_check) : 'không có dữ liệu'}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
    </Shell>
  );
}

export function BaselineScreen() {
  const state = useRows('baseline');
  return (
    <Shell title="Độ đầy đủ dữ liệu nền" subtitle="Ad account, ngày liên tục, ngày thiếu và trường thiếu">
      {state.loading ? <p>Đang tải…</p> : null}
      {state.error ? <p className="error" role="alert">{state.error}</p> : null}
      {!state.loading && state.rows.length === 0 ? <p>không có dữ liệu</p> : null}
      <div className="data-table-wrap">
        <Table className="data-table">
          <thead><tr><th>Ad account</th><th>Ngày liên tục</th><th>Ngày thiếu</th><th>Trường thiếu</th></tr></thead>
          <tbody>{state.rows.map((row) => <tr key={row.id}><td>{String(row.ad_account)}</td><td>{String(row.consecutive_days)}</td><td>{String(row.missing_days)}</td><td>{String(row.missing_fields)}</td></tr>)}</tbody>
        </Table>
      </div>
    </Shell>
  );
}

export function BrandScreen() {
  const brand = useRows('brand');
  const kb = useRows('kb');
  const [colors, setColors] = useState('');
  const [fonts, setFonts] = useState('');
  const [voice, setVoice] = useState('');
  const [terms, setTerms] = useState('');
  return (
    <Shell title="Brand Kit và Knowledge Base" subtitle="Màu, font, giọng văn, thuật ngữ và nguồn">
      <Card>
        <h2>Brand Kit</h2>
        {brand.error ? <p className="error" role="alert">{brand.error}</p> : null}
        {!brand.loading && brand.rows.length === 0 ? <p>không có dữ liệu</p> : null}
        <div className="maa-brand-cards">
          {brand.rows.map((row) => (
            <article className="maa-brand-card" key={`card-${row.id}`}>
              <dl>
                <div><dt>Màu</dt><dd>{String(row.colors)}</dd></div>
                <div><dt>Font</dt><dd>{String(row.fonts)}</dd></div>
                <div><dt>Giọng văn</dt><dd>{String(row.voice)}</dd></div>
                <div><dt>Thuật ngữ</dt><dd>{String(row.terms)}</dd></div>
              </dl>
              <StatusChip value={row.status} />
              {brand.canDecide(row) ? (
                <div className="maa-brand-card__actions">
                  <Button size="sm" onClick={() => void brand.send(`brand/${row.id}`, { decision: 'approve' })}>Duyệt</Button>
                  <Button size="sm" variant="danger" onClick={() => void brand.send(`brand/${row.id}`, { decision: 'reject' })}>Từ chối</Button>
                </div>
              ) : null}
            </article>
          ))}
        </div>
        <div className="data-table-wrap maa-brand-table">
          <Table className="data-table">
            <thead><tr><th>Màu</th><th>Font</th><th>Giọng văn</th><th>Thuật ngữ</th><th>Trạng thái</th><th></th></tr></thead>
            <tbody>
              {brand.rows.map((row) => (
                <tr key={row.id}>
                  <td data-label="Màu">{String(row.colors)}</td><td data-label="Font">{String(row.fonts)}</td><td data-label="Giọng văn">{String(row.voice)}</td><td data-label="Thuật ngữ">{String(row.terms)}</td>
                  <td><StatusChip value={row.status} /></td>
                  <td>
                    {brand.canDecide(row) ? (
                      <>
                        <Button size="sm" onClick={() => void brand.send(`brand/${row.id}`, { decision: 'approve' })}>Duyệt</Button>
                        <Button size="sm" variant="danger" onClick={() => void brand.send(`brand/${row.id}`, { decision: 'reject' })}>Từ chối</Button>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
        <form onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (!colors.trim() || !fonts.trim() || !voice.trim() || !terms.trim()) {
            brand.setFieldError('Cần nhập màu, font, giọng văn và thuật ngữ.');
            return;
          }
          void brand.send('brand', { action: 'create', fields: { colors, fonts, voice, terms } });
        }}>
          <Field id="brand-colors" label="Màu" value={colors} onChange={setColors} error={brand.fieldError} />
          <Field id="brand-fonts" label="Font" value={fonts} onChange={setFonts} />
          <Field id="brand-voice" label="Giọng văn" value={voice} onChange={setVoice} />
          <Field id="brand-terms" label="Thuật ngữ" value={terms} onChange={setTerms} />
          <Button type="submit" size="sm">Lưu</Button>
        </form>
      </Card>
      <Card>
        <h2>Knowledge Base</h2>
        {kb.error ? <p className="error" role="alert">{kb.error}</p> : null}
        {!kb.loading && kb.rows.length === 0 ? <p>không có dữ liệu</p> : null}
        <div className="data-table-wrap">
          <Table className="data-table">
            <thead><tr><th>Nguồn</th><th>Hiệu lực</th><th>Claim</th><th>Trạng thái</th></tr></thead>
            <tbody>{kb.rows.map((row) => <tr key={row.id}><td>{String(row.source)}</td><td>{String(row.valid_until)}</td><td>{String(row.claim)}</td><td><StatusChip value={row.status} /></td></tr>)}</tbody>
          </Table>
        </div>
      </Card>
    </Shell>
  );
}

export function SacScreen() {
  const state = useRows('sac');
  const [client, setClient] = useState('');
  const [categories, setCategories] = useState('');
  const [country, setCountry] = useState('');
  return (
    <Shell title="Quyết định SAC" subtitle="Danh mục, quốc gia nhà quảng cáo và finding AUD-35, AUD-21">
      {state.loading ? <p>Đang tải…</p> : null}
      {state.error ? <p className="error" role="alert">{state.error}</p> : null}
      {!state.loading && state.rows.length === 0 ? <p>không có dữ liệu</p> : null}
      {state.rows.map((row) => (
        <Card key={row.id}>
          <div className="data-table-wrap">
            <Table className="data-table">
              <thead><tr><th>Khách</th><th>Danh mục</th><th>advertiser_country</th><th>Người khai</th><th>Người duyệt</th><th>Trạng thái</th><th></th></tr></thead>
              <tbody>
                <tr>
                  <td>{String(row.client)}</td>
                  <td>{String(row.categories)}</td>
                  <td>{String(row.advertiser_country)}</td>
                  <td>{String(row.declared_by)}</td>
                  <td>{String(row.approved_by || 'chưa duyệt')}</td>
                  <td><StatusChip value={row.status} /></td>
                  <td>
                    {state.canDecide(row) ? (
                      <>
                        <Button size="sm" onClick={() => void state.send(`sac/${row.id}`, { decision: 'approve' })}>Duyệt</Button>
                        <Button size="sm" variant="danger" onClick={() => void state.send(`sac/${row.id}`, { decision: 'reject' })}>Từ chối</Button>
                      </>
                    ) : null}
                  </td>
                </tr>
              </tbody>
            </Table>
          </div>
          <h3>Finding</h3>
          <div className="data-table-wrap">
            <Table className="data-table">
              <thead><tr><th>Mã</th><th>Mức độ</th><th>Mô tả</th></tr></thead>
              <tbody>
                {(Array.isArray(row.findings) ? row.findings : []).map((finding) => {
                  const item = finding as { code: string; severity: string; summary: string };
                  return <tr key={item.code}><td>{item.code}</td><td><StatusChip value={item.severity} /></td><td>{item.summary}</td></tr>;
                })}
              </tbody>
            </Table>
          </div>
        </Card>
      ))}
      <form onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (!client.trim() || !categories.trim() || !country.trim()) {
          state.setFieldError('Cần nhập khách, danh mục và quốc gia.');
          return;
        }
        void state.send('sac', { action: 'create', fields: { client, categories, advertiser_country: country, declared_by: state.user?.id || '', approved_by: '', findings: [] } });
      }}>
        <Field id="sac-client" label="Khách" value={client} onChange={setClient} error={state.fieldError} />
        <Field id="sac-cat" label="Danh mục" value={categories} onChange={setCategories} />
        <Field id="sac-country" label="Quốc gia nhà quảng cáo" value={country} onChange={setCountry} />
        <Button type="submit" size="sm">Khai báo</Button>
      </form>
    </Shell>
  );
}

export function HubScreen() {
  const links = [
    ['/meta/agent/kpi', 'Mục tiêu KPI'],
    ['/meta/agent/notifications', 'Thông báo Zalo'],
    ['/meta/agent/digest', 'Báo cáo'],
    ['/meta/agent/audit', 'Audit'],
    ['/meta/agent/health', 'Sức khoẻ tài khoản'],
    ['/meta/agent/seasonality', 'Mùa vụ và handoff'],
    ['/meta/agent/signal', 'Chất lượng tín hiệu'],
    ['/meta/agent/baseline', 'Độ đầy đủ'],
    ['/meta/agent/brand', 'Brand Kit'],
    ['/meta/agent/sac', 'Quyết định SAC'],
  ];
  return (
    <Shell title="Trung tâm agent" subtitle="Các màn đã có dữ liệu từ đợt B5 đến B16">
      <div className="maa-grid maa-grid--2">
        {links.map(([href, label]) => (
          <Card key={href}><a href={href}>{label}</a></Card>
        ))}
      </div>
    </Shell>
  );
}
