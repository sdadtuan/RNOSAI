'use client';

import { useState } from 'react';
import { Button, Card, Chip, Input, Select } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { metaAgentContentEnabled } from '@/lib/meta-agent/flags';
import type { Tone } from '@/lib/meta-agent/recommendations';
import {
  CONTENT_CHANNELS,
  FORMATS,
  OBJECTIVES,
  SLOT_STATUS,
  WEEKDAYS,
  approveCalendar,
  archivePillar,
  archiveTemplate,
  channelLabel,
  createPillar,
  createSlot,
  createTemplate,
  deleteSlot,
  formatLabel,
  listCalendar,
  listCampaigns,
  listClients,
  listPillars,
  listTemplates,
  localTime,
  objectiveLabel,
  parseTimes,
  planningErrorText,
  proposeCalendar,
  updatePillar,
  weightSum,
  type ClientRow,
  type ContentChannel,
  type Objective,
  type PlanningAccess,
  type Slot,
} from '@/lib/meta-agent/content-planning';
import { FailureNotice, FormField, ScrollFrame, useLoader } from './console-parts';
import { ToneBadge } from './recommendation-parts';
import { MetaAgentPageShell } from './MetaAgentPageShell';

const FLAG = 'NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED';
const DEFAULT_TZ = 'Asia/Ho_Chi_Minh';

/* ---------- Phần dùng chung: chọn khách, thông báo ---------- */

function useClients() {
  return useLoader(listClients, true, 'content-clients');
}

function ClientPicker({ clients, value, onChange }: { clients: ClientRow[]; value: string; onChange: (id: string) => void }) {
  return (
    <FormField id="content-client" label="Khách">
      <Select id="content-client" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Chọn khách</option>
        {clients.map((c) => (
          <option key={c.id} value={c.id}>{c.name}</option>
        ))}
      </Select>
    </FormField>
  );
}

function Notice({ error, done }: { error: string; done: string }) {
  if (error) return <p className="error" role="alert">{error}</p>;
  if (done) return <div className="maa-callout maa-callout--ok" role="status">{done}</div>;
  return null;
}

function useWriter() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  async function run(action: (token: string) => Promise<unknown>, okText: string, after: () => Promise<void>) {
    const token = getAccessToken();
    if (!token) {
      setError('Chưa đăng nhập. Đăng nhập lại.');
      return;
    }
    setBusy(true);
    setError('');
    setDone('');
    try {
      await action(token);
      setDone(okText);
      await after();
    } catch (caught) {
      setError(planningErrorText(caught));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, done, run };
}

function ReadOnly({ access }: { access: PlanningAccess | undefined }) {
  if (!access || access.can_manage) return null;
  return <div className="maa-callout maa-callout--info" role="status">Bạn chỉ xem được. Sửa lịch cần quyền quản lý lịch nội dung.</div>;
}

/* ---------- Content pillar ---------- */

function PillarsBody() {
  const clients = useClients();
  const [clientId, setClientId] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const pillars = useLoader((token) => listPillars(token, clientId, showArchived), Boolean(clientId), `pillars-${clientId}-${showArchived}`);
  const templates = useLoader((token) => listTemplates(token, clientId), Boolean(clientId), `templates-${clientId}`);
  const write = useWriter();
  const [name, setName] = useState('');
  const [objective, setObjective] = useState<Objective>('awareness');
  const [weight, setWeight] = useState('');
  const [voice, setVoice] = useState('');
  const [tplPillar, setTplPillar] = useState('');
  const [tplChannel, setTplChannel] = useState<ContentChannel>('facebook_page');
  const [tplFormat, setTplFormat] = useState('post');
  const [tplCaption, setTplCaption] = useState('');

  if (clients.failure) return <FailureNotice failure={clients.failure} onRetry={() => void clients.reload()} subject="danh sách khách" />;
  const rows = pillars.data?.rows ?? [];
  const canManage = Boolean(pillars.data?.access.can_manage);
  const sum = weightSum(rows);
  const reload = async () => {
    await pillars.reload();
    await templates.reload();
  };

  return (
    <>
      <Card>
        <ClientPicker clients={clients.data?.rows ?? []} value={clientId} onChange={setClientId} />
        <label><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Hiện pillar đã lưu trữ</label>
      </Card>
      {!clientId ? <p>Chọn khách để xem content pillar.</p> : null}
      {pillars.failure ? <FailureNotice failure={pillars.failure} onRetry={() => void pillars.reload()} subject="content pillar" /> : null}
      {clientId && pillars.data ? (
        <Card>
          <ReadOnly access={pillars.data.access} />
          <p data-testid="content-weight-sum">
            Tổng tỷ trọng pillar đang bật: <b>{sum}%</b>{sum > 100 ? ' (vượt 100%)' : ''}
          </p>
          <ScrollFrame>
            <table className="data-table">
              <thead><tr><th>Tên</th><th>Mục tiêu</th><th>Tỷ trọng</th><th>Giọng</th><th>Trạng thái</th><th /></tr></thead>
              <tbody>
                {rows.length === 0 ? <tr><td colSpan={6}>Chưa có pillar.</td></tr> : null}
                {rows.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td>{objectiveLabel(p.objective)}</td>
                    <td>
                      {canManage && p.status === 'active' ? (
                        <Input aria-label={`Tỷ trọng ${p.name}`} type="number" min={0} max={100} step={0.01} defaultValue={p.weight_pct ?? ''}
                          onBlur={(e) => {
                            const next = e.target.value === '' ? null : Number(e.target.value);
                            if (next !== p.weight_pct) void write.run((t) => updatePillar(t, p.id, { client_id: clientId, weight_pct: next }), 'Đã lưu tỷ trọng.', reload);
                          }} />
                      ) : p.weight_pct === null ? 'Chưa chốt' : `${p.weight_pct}%`}
                    </td>
                    <td>{p.voice_notes ?? 'Chưa chốt'}</td>
                    <td>{p.status === 'active' ? 'Đang bật' : 'Đã lưu trữ'}</td>
                    <td>
                      {canManage && p.status === 'active' ? (
                        <Button size="sm" variant="secondary" disabled={write.busy}
                          onClick={() => void write.run((t) => archivePillar(t, p.id, clientId), 'Đã lưu trữ pillar.', reload)}>Lưu trữ</Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollFrame>
        </Card>
      ) : null}
      {clientId && canManage ? (
        <Card>
          <h3>Thêm pillar</h3>
          <FormField id="pillar-name" label="Tên"><Input id="pillar-name" value={name} onChange={(e) => setName(e.target.value)} /></FormField>
          <FormField id="pillar-objective" label="Mục tiêu">
            <Select id="pillar-objective" value={objective} onChange={(e) => setObjective(e.target.value as Objective)}>
              {OBJECTIVES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
          </FormField>
          <FormField id="pillar-weight" label="Tỷ trọng (%)" hint="Để trống nếu chưa chốt. Tổng các pillar đang bật không quá 100%.">
            <Input id="pillar-weight" type="number" min={0} max={100} step={0.01} value={weight} onChange={(e) => setWeight(e.target.value)} />
          </FormField>
          <FormField id="pillar-voice" label="Giọng"><Input id="pillar-voice" value={voice} onChange={(e) => setVoice(e.target.value)} /></FormField>
          <Button disabled={write.busy || !name.trim()} onClick={() => void write.run(
            (t) => createPillar(t, { client_id: clientId, name, objective, weight_pct: weight === '' ? null : Number(weight), voice_notes: voice || null }),
            'Đã thêm pillar.',
            async () => { setName(''); setWeight(''); setVoice(''); await reload(); },
          )}>Thêm pillar</Button>
        </Card>
      ) : null}
      {clientId && templates.data ? (
        <Card>
          <h3>Template theo pillar</h3>
          <ScrollFrame>
            <table className="data-table">
              <thead><tr><th>Pillar</th><th>Kênh</th><th>Định dạng</th><th>Nội dung mẫu</th><th>Trạng thái</th><th /></tr></thead>
              <tbody>
                {templates.data.rows.length === 0 ? <tr><td colSpan={6}>Chưa có template.</td></tr> : null}
                {templates.data.rows.map((t) => (
                  <tr key={t.id}>
                    <td>{t.pillar_name ?? 'Chưa chốt'}</td>
                    <td>{channelLabel(t.channel)}</td>
                    <td>{formatLabel(t.format)}</td>
                    <td>{t.caption ?? t.script ?? 'Chưa chốt'}</td>
                    <td>{t.status === 'draft' ? 'Đang dùng' : 'Đã lưu trữ'}</td>
                    <td>
                      {canManage && t.status === 'draft' ? (
                        <Button size="sm" variant="secondary" disabled={write.busy}
                          onClick={() => void write.run((tok) => archiveTemplate(tok, t.id, clientId), 'Đã lưu trữ template.', reload)}>Lưu trữ</Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollFrame>
          {canManage ? (
            <>
              <FormField id="tpl-pillar" label="Pillar">
                <Select id="tpl-pillar" value={tplPillar} onChange={(e) => setTplPillar(e.target.value)}>
                  <option value="">Chọn pillar</option>
                  {rows.filter((p) => p.status === 'active').map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </Select>
              </FormField>
              <FormField id="tpl-channel" label="Kênh">
                <Select id="tpl-channel" value={tplChannel} onChange={(e) => setTplChannel(e.target.value as ContentChannel)}>
                  {CONTENT_CHANNELS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                </Select>
              </FormField>
              <FormField id="tpl-format" label="Định dạng">
                <Select id="tpl-format" value={tplFormat} onChange={(e) => setTplFormat(e.target.value)}>
                  {FORMATS.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
                </Select>
              </FormField>
              <FormField id="tpl-caption" label="Nội dung mẫu" hint="Chỗ trống để điền, ví dụ {hook}, {cta}.">
                <Input id="tpl-caption" value={tplCaption} onChange={(e) => setTplCaption(e.target.value)} />
              </FormField>
              <Button disabled={write.busy || !tplPillar} onClick={() => void write.run(
                (t) => createTemplate(t, { client_id: clientId, pillar_id: tplPillar, channel: tplChannel, format: tplFormat, caption: tplCaption || null }),
                'Đã thêm template.',
                async () => { setTplCaption(''); await reload(); },
              )}>Thêm template</Button>
            </>
          ) : null}
        </Card>
      ) : null}
      <Notice error={write.error} done={write.done} />
    </>
  );
}

/* ---------- Lịch nội dung ---------- */

function CalendarBody() {
  const clients = useClients();
  const [clientId, setClientId] = useState('');
  const [channelFilter, setChannelFilter] = useState('');
  const slots = useLoader((token) => listCalendar(token, clientId, channelFilter || undefined), Boolean(clientId), `calendar-${clientId}-${channelFilter}`);
  const pillars = useLoader((token) => listPillars(token, clientId), Boolean(clientId), `cal-pillars-${clientId}`);
  const campaigns = useLoader((token) => listCampaigns(token, clientId), Boolean(clientId), `cal-campaigns-${clientId}`);
  const templates = useLoader((token) => listTemplates(token, clientId), Boolean(clientId), `cal-templates-${clientId}`);
  const write = useWriter();
  const [selected, setSelected] = useState<string[]>([]);
  // Đề xuất
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [tz, setTz] = useState(DEFAULT_TZ);
  const [channels, setChannels] = useState<ContentChannel[]>(['facebook_page']);
  const [perWeek, setPerWeek] = useState<Record<ContentChannel, string>>({ facebook_page: '', instagram: '' });
  const [times, setTimes] = useState('09:00');
  const [days, setDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [campaign, setCampaign] = useState('');
  const [replace, setReplace] = useState(false);
  // Thêm lịch thủ công
  const [slotChannel, setSlotChannel] = useState<ContentChannel>('facebook_page');
  const [slotLocal, setSlotLocal] = useState('');
  const [slotPillar, setSlotPillar] = useState('');
  const [slotTemplate, setSlotTemplate] = useState('');

  if (clients.failure) return <FailureNotice failure={clients.failure} onRetry={() => void clients.reload()} subject="danh sách khách" />;
  const rows = slots.data?.rows ?? [];
  const canManage = Boolean(slots.data?.access.can_manage);
  const pending = rows.filter((s) => s.status !== 'approved');
  const parsedTimes = parseTimes(times);
  const reload = async () => {
    setSelected([]);
    await slots.reload();
  };
  const toggle = (list: number[], value: number) => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value].sort());
  const slotTemplates = (templates.data?.rows ?? []).filter((t) => t.status === 'draft' && t.channel === slotChannel && (!slotPillar || t.pillar_id === slotPillar));
  const chosenTemplate = slotTemplates.find((t) => t.id === slotTemplate);

  return (
    <>
      <Card>
        <ClientPicker clients={clients.data?.rows ?? []} value={clientId} onChange={(id) => { setClientId(id); setSelected([]); }} />
        <FormField id="cal-channel-filter" label="Kênh">
          <Select id="cal-channel-filter" value={channelFilter} onChange={(e) => setChannelFilter(e.target.value)}>
            <option value="">Tất cả</option>
            {CONTENT_CHANNELS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </Select>
        </FormField>
      </Card>
      {!clientId ? <p>Chọn khách để xem lịch nội dung.</p> : null}
      {slots.failure ? <FailureNotice failure={slots.failure} onRetry={() => void slots.reload()} subject="lịch nội dung" /> : null}
      {clientId && slots.data ? (
        <Card>
          <ReadOnly access={slots.data.access} />
          <ScrollFrame>
            <table className="data-table">
              <thead><tr>{canManage ? <th /> : null}<th>Giờ của khách</th><th>Kênh</th><th>Pillar</th><th>Mục tiêu</th><th>Chiến dịch</th><th>Trạng thái</th>{canManage ? <th /> : null}</tr></thead>
              <tbody>
                {rows.length === 0 ? <tr><td colSpan={8}>Chưa có lịch.</td></tr> : null}
                {rows.map((s: Slot) => (
                  <tr key={s.id}>
                    {canManage ? (
                      <td>{s.status !== 'approved' ? (
                        <input type="checkbox" aria-label="Chọn để duyệt" checked={selected.includes(s.id)}
                          onChange={(e) => setSelected(e.target.checked ? [...selected, s.id] : selected.filter((id) => id !== s.id))} />
                      ) : null}</td>
                    ) : null}
                    <td>{localTime(s.planned_at, s.timezone)} <small>({s.timezone})</small></td>
                    <td>{channelLabel(s.channel)}</td>
                    <td>{s.pillar_name ?? 'Chưa chốt'}</td>
                    <td>{objectiveLabel(s.objective)}</td>
                    <td>{s.campaign_ref ?? 'Chưa chốt'}</td>
                    <td>
                      <ToneBadge view={{ label: SLOT_STATUS[s.status]?.label ?? s.status, tone: (SLOT_STATUS[s.status]?.tone ?? 'muted') as Tone }} />
                      {s.auto_approved ? <small> tự duyệt</small> : null}
                      {s.approved_at ? <small> {localTime(s.approved_at, s.timezone)}</small> : null}
                    </td>
                    {canManage ? (
                      <td>{s.status !== 'approved' ? (
                        <Button size="sm" variant="danger" disabled={write.busy}
                          onClick={() => void write.run((t) => deleteSlot(t, s.id, clientId), 'Đã xoá lịch.', reload)}>Xoá</Button>
                      ) : null}</td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollFrame>
          {canManage ? (
            <Button disabled={write.busy || selected.length === 0}
              onClick={() => void write.run((t) => approveCalendar(t, clientId, selected), `Đã duyệt ${selected.length} lịch.`, reload)}>
              Duyệt {selected.length || ''} lịch đã chọn
            </Button>
          ) : null}
          {pending.length > 0 ? <p>{pending.length} lịch đang chờ duyệt.</p> : null}
        </Card>
      ) : null}
      {clientId && canManage ? (
        <Card>
          <h3>Đề xuất lịch</h3>
          <p>Lịch đề xuất luôn ở trạng thái chờ duyệt. Chỉ người duyệt lịch mới chuyển sang đã duyệt.</p>
          <FormField id="prop-from" label="Từ ngày"><Input id="prop-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></FormField>
          <FormField id="prop-to" label="Đến ngày" hint="Tối đa 92 ngày."><Input id="prop-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></FormField>
          <FormField id="prop-tz" label="Múi giờ của khách"><Input id="prop-tz" value={tz} onChange={(e) => setTz(e.target.value)} /></FormField>
          <FormField id="prop-channels" label="Kênh">
            <div>
              {CONTENT_CHANNELS.map((c) => (
                <Chip key={c.value} active={channels.includes(c.value)}
                  onClick={() => setChannels(channels.includes(c.value) ? channels.filter((v) => v !== c.value) : [...channels, c.value])}>{c.label}</Chip>
              ))}
            </div>
          </FormField>
          {channels.map((c) => (
            <FormField key={c} id={`prop-freq-${c}`} label={`Số bài mỗi tuần: ${channelLabel(c)}`} hint="Theo thoả thuận với khách.">
              <Input id={`prop-freq-${c}`} type="number" min={0} max={21} value={perWeek[c]} onChange={(e) => setPerWeek({ ...perWeek, [c]: e.target.value })} />
            </FormField>
          ))}
          <FormField id="prop-times" label="Giờ đăng" hint="Giờ địa phương của khách, cách nhau bằng dấu phẩy. Ví dụ 09:00, 19:30." error={parsedTimes ? undefined : 'Giờ dạng HH:MM.'}>
            <Input id="prop-times" value={times} onChange={(e) => setTimes(e.target.value)} error={!parsedTimes} />
          </FormField>
          <FormField id="prop-days" label="Ngày đăng trong tuần">
            <div>{WEEKDAYS.map((d) => <Chip key={d.value} active={days.includes(d.value)} onClick={() => setDays(toggle(days, d.value))}>{d.label}</Chip>)}</div>
          </FormField>
          <FormField id="prop-campaign" label="Chiến dịch ads liên quan (chỉ đọc)">
            <Select id="prop-campaign" value={campaign} onChange={(e) => setCampaign(e.target.value)}>
              <option value="">Không gắn</option>
              {(campaigns.data?.rows ?? []).map((c) => <option key={c.campaign_ref} value={c.campaign_ref}>{c.name ?? c.campaign_ref}</option>)}
            </Select>
          </FormField>
          <label><input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> Thay lịch đề xuất cũ chưa duyệt trong khoảng này</label>
          <div>
            <Button disabled={write.busy || !from || !to || channels.length === 0 || !parsedTimes || channels.some((c) => perWeek[c] === '')}
              onClick={() => void write.run(
                (t) => proposeCalendar(t, {
                  client_id: clientId, date_from: from, date_to: to, timezone: tz, channels,
                  posts_per_week: Object.fromEntries(channels.map((c) => [c, Number(perWeek[c])])),
                  post_times: parsedTimes ?? [], weekdays: days, campaign_ref: campaign || null, replace_proposed: replace,
                }),
                'Đã tạo lịch đề xuất, đang chờ duyệt.',
                reload,
              )}>Đề xuất lịch</Button>
          </div>
        </Card>
      ) : null}
      {clientId && canManage ? (
        <Card>
          <h3>Thêm lịch</h3>
          <FormField id="slot-channel" label="Kênh">
            <Select id="slot-channel" value={slotChannel} onChange={(e) => { setSlotChannel(e.target.value as ContentChannel); setSlotTemplate(''); }}>
              {CONTENT_CHANNELS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </Select>
          </FormField>
          <FormField id="slot-time" label={`Giờ đăng (${tz})`}>
            <Input id="slot-time" type="datetime-local" value={slotLocal} onChange={(e) => setSlotLocal(e.target.value)} />
          </FormField>
          <FormField id="slot-pillar" label="Pillar">
            <Select id="slot-pillar" value={slotPillar} onChange={(e) => { setSlotPillar(e.target.value); setSlotTemplate(''); }}>
              <option value="">Chưa chọn</option>
              {(pillars.data?.rows ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </FormField>
          <FormField id="slot-template" label="Template theo pillar" hint="Chỉ để xem trước nội dung mẫu khi lên lịch.">
            <Select id="slot-template" value={slotTemplate} onChange={(e) => setSlotTemplate(e.target.value)}>
              <option value="">Không dùng</option>
              {slotTemplates.map((t) => <option key={t.id} value={t.id}>{formatLabel(t.format)}: {(t.caption ?? t.script ?? '').slice(0, 60)}</option>)}
            </Select>
          </FormField>
          {chosenTemplate ? <div className="maa-callout maa-callout--info" role="status">{chosenTemplate.caption ?? chosenTemplate.script}</div> : null}
          <Button disabled={write.busy || !slotLocal} onClick={() => void write.run(
            async (t) => {
              // datetime-local là giờ treo tường; đổi sang UTC theo múi giờ của khách trước khi gửi.
              const planned = wallTimeToIso(slotLocal, tz);
              await createSlot(t, { client_id: clientId, channel: slotChannel, planned_at: planned, timezone: tz, pillar_id: slotPillar || null });
            },
            'Đã thêm lịch, đang chờ duyệt.',
            async () => { setSlotLocal(''); await reload(); },
          )}>Thêm lịch</Button>
        </Card>
      ) : null}
      <Notice error={write.error} done={write.done} />
    </>
  );
}

/** "2027-03-03T19:30" theo múi giờ tz -> ISO UTC. */
export function wallTimeToIso(local: string, tz: string): string {
  const guess = new Date(`${local}:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(guess);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const shown = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return new Date(guess.getTime() - (shown - guess.getTime())).toISOString();
}

export function ContentPillarsScreen() {
  return (
    <MetaAgentPageShell title="Content pillar" subtitle="Pillar, tỷ trọng và template theo pillar của từng khách" featureEnabled={metaAgentContentEnabled()} featureFlagName={FLAG}>
      <PillarsBody />
    </MetaAgentPageShell>
  );
}

export function ContentCalendarScreen() {
  return (
    <MetaAgentPageShell title="Lịch nội dung" subtitle="Lên lịch, đề xuất và duyệt lịch đăng Facebook Page, Instagram" featureEnabled={metaAgentContentEnabled()} featureFlagName={FLAG}>
      <CalendarBody />
    </MetaAgentPageShell>
  );
}
