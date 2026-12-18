'use client';

import { useMemo, useState, type FormEvent } from 'react';
import { Button, Card, Chip, Input, Select, StatCard, Table, Tabs } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import {
  addPin,
  consoleErrorText,
  endPin,
  fetchAutonomy,
  fetchLlm,
  fetchParams,
  fetchPins,
  fetchPlaybooks,
  fetchRoles,
  fetchSettingsOverview,
  levelChangeOptions,
  levelView,
  paramStatusView,
  saveAutonomy,
  savePlaybook,
  selectableLevels,
  writableLevels,
  showValue,
  validateAdAccount,
  validateClient,
  validateObjectId,
  validatePlaybookCode,
  validateUntil,
  groupParams,
  llmStateView,
  percent,
  type LlmCapState,
  type ClientOption,
  type SettingsAccess,
} from '@/lib/meta-agent/console';
import { metaAgentSettingsEnabled } from '@/lib/meta-agent/flags';
import { formatDateTime, NOT_SET } from '@/lib/meta-agent/recommendations';
import { FailureNotice, FormField, OpenQuestion, useLoader } from './console-parts';
import { MetaAgentPageShell } from './MetaAgentPageShell';
import { ToneBadge } from './recommendation-parts';

type TabId = 'autonomy' | 'playbooks' | 'pins' | 'params' | 'roles' | 'llm';

function clientName(clients: ClientOption[], id: string, name: string | null): string {
  return (name ?? '').trim() || clients.find((c) => c.id === id)?.name || `Khách ${id.slice(0, 8)}`;
}

/** Chạy một thao tác ghi: khoá nút khi đang chạy, giữ thông báo lỗi và kết quả. */
function useWrite() {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  async function run(key: string, action: (token: string) => Promise<unknown>, okText: string, after: () => Promise<void>) {
    const token = getAccessToken();
    if (!token) {
      setError('Chưa đăng nhập. Đăng nhập lại.');
      return false;
    }
    setBusy(key);
    setError('');
    setDone('');
    try {
      await action(token);
      setDone(okText);
      await after();
      return true;
    } catch (caught) {
      setError(consoleErrorText(caught, 'Không lưu được.'));
      return false;
    } finally {
      setBusy('');
    }
  }
  return { busy, error, done, run };
}

function WriteResult({ error, done }: { error: string; done: string }) {
  return (
    <>
      {error ? (
        <p className="error" role="alert" data-testid="maa-write-error">
          {error}
        </p>
      ) : null}
      {done ? (
        <div className="maa-callout maa-callout--ok" role="status" data-testid="maa-done">
          <span>{done}</span>
        </div>
      ) : null}
    </>
  );
}

function AuditOffNotice({ access }: { access: SettingsAccess }) {
  if (access.audit_log_enabled) return null;
  return (
    <div className="maa-callout maa-callout--info" role="status" data-testid="maa-audit-off">
      <b>Chưa ghi được thay đổi</b>
      <span>
        Nhật ký audit đang tắt (<span className="maa-param">PTT_META_AGENT_AUDIT_LOG_ENABLED</span>). Mỗi thay đổi phải
        có dấu vết nên các nút ghi đang ẩn.
      </span>
    </div>
  );
}

function clientOptions(clients: ClientOption[]) {
  return (
    <>
      <option value="">Chọn khách</option>
      {clients.map((client) => (
        <option key={client.id} value={client.id}>
          {client.name}
        </option>
      ))}
    </>
  );
}

/* ---------- Mức tự chủ ---------- */

function AutonomyTab() {
  const list = useLoader(fetchAutonomy, true, 'autonomy');
  const write = useWrite();
  const [client, setClient] = useState('');
  const [adAccount, setAdAccount] = useState('');
  const [level, setLevel] = useState('');
  const [errors, setErrors] = useState<{ client?: string; ad?: string }>({});
  if (list.loading && !list.data) return <p>Đang tải…</p>;
  if (list.failure) return <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="mức tự chủ" />;
  if (!list.data) return null;
  const { rows, clients, access } = list.data;
  const levels = selectableLevels(access);
  const canWrite = levels.length > 0 && access.audit_log_enabled;
  const chosen = level && levels.includes(level) ? level : (levels[levels.length - 1] ?? '');

  async function apply(clientId: string, ad: string, next: string, key: string) {
    return write.run(key, (token) => saveAutonomy(token, { client_id: clientId, ad_account_id: ad, level: next }), `Đã đặt mức ${next}.`, list.reload);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const next = { client: validateClient(client), ad: validateAdAccount(adAccount) };
    setErrors(next);
    if (next.client || next.ad) return;
    if (await apply(client, adAccount.trim(), chosen, 'form')) setAdAccount('');
  }

  return (
    <>
      <OpenQuestion>
        <b>Mức tự chủ ở GĐ2</b>
        <span>Chỉ có L0 (chỉ đề xuất) và L1 (cần người duyệt). L2 trở lên chưa tồn tại; không có mức tự động chạy.</span>
        <span data-testid="maa-max-level">
          Mức tối đa (<span className="maa-param">autonomy.max_level</span>): {access.max_level ?? NOT_SET}
          {access.max_level ? null : '. Chưa có tham số này nên chỉ ghi được L0.'}
        </span>
      </OpenQuestion>
      <AuditOffNotice access={access} />
      <Card>
        <h3>Mức tự chủ theo khách và Ad account</h3>
        {rows.length === 0 ? (
          <p data-testid="maa-empty">Chưa có mức nào được đặt. Mặc định mỗi Ad account là L0.</p>
        ) : (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Mức tự chủ">
              <thead>
                <tr>
                  <th>Khách</th>
                  <th>Ad account</th>
                  <th>Mức hiện tại</th>
                  <th>Đặt lúc</th>
                  <th>Đổi mức</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const options = levelChangeOptions(row.level, access);
                  return (
                    <tr key={row.id}>
                      <td>{clientName(clients, row.client_id, row.client_name)}</td>
                      <td className="mono">{row.ad_account_id}</td>
                      <td>
                        <ToneBadge view={levelView(row.level)} />
                      </td>
                      <td>{formatDateTime(row.created_at)}</td>
                      <td>
                        {options.length === 0 ? (
                          <span className="maa-sm muted">Chỉ xem</span>
                        ) : (
                          <div className="maa-row">
                            {options.map((option) => (
                              <Button
                                key={option}
                                size="sm"
                                variant="secondary"
                                disabled={write.busy !== ''}
                                onClick={() => void apply(row.client_id, row.ad_account_id, option, `${row.id}-${option}`)}
                              >
                                Đặt {option}
                              </Button>
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          </div>
        )}
        <WriteResult error={write.error} done={write.done} />
      </Card>
      {canWrite ? (
        <Card>
          <h3>Đặt mức cho Ad account</h3>
          {!access.can_manage_autonomy ? (
            <p className="maa-sm muted" data-testid="maa-lower-only">
              Bạn chỉ được hạ mức (về L0), không được nâng.
            </p>
          ) : null}
          <form onSubmit={(event) => void submit(event)} noValidate className="maa-form">
            <FormField id="aut-client" label="Khách" error={errors.client}>
              <Select id="aut-client" value={client} error={Boolean(errors.client)} onChange={(e) => setClient(e.target.value)}>
                {clientOptions(clients)}
              </Select>
            </FormField>
            <FormField id="aut-ad" label="Ad account" error={errors.ad} hint="Ví dụ act_1234567890">
              <Input id="aut-ad" value={adAccount} error={Boolean(errors.ad)} onChange={(e) => setAdAccount(e.target.value)} />
            </FormField>
            <FormField id="aut-level" label="Mức tự chủ">
              <Select id="aut-level" value={chosen} onChange={(e) => setLevel(e.target.value)}>
                {levels.map((item) => (
                  <option key={item} value={item}>
                    {levelView(item).label}
                  </option>
                ))}
              </Select>
            </FormField>
            <div className="maa-row">
              <Button type="submit" size="sm" disabled={write.busy !== ''}>
                Lưu mức
              </Button>
            </div>
          </form>
        </Card>
      ) : null}
    </>
  );
}

/* ---------- Playbook ---------- */

function PlaybooksTab() {
  const list = useLoader(fetchPlaybooks, true, 'playbooks');
  const write = useWrite();
  const [client, setClient] = useState('');
  const [code, setCode] = useState('');
  const [enabled, setEnabled] = useState('1');
  const [maxLevel, setMaxLevel] = useState('L0');
  const [errors, setErrors] = useState<{ client?: string; code?: string }>({});
  if (list.loading && !list.data) return <p>Đang tải…</p>;
  if (list.failure) return <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="playbook" />;
  if (!list.data) return null;
  const { rows, clients, access } = list.data;
  const canEdit = access.can_edit_playbooks && access.audit_log_enabled;
  const levels = writableLevels(access.max_level);

  async function apply(clientId: string, playbook: string, on: boolean, max: string, key: string) {
    return write.run(
      key,
      (token) => savePlaybook(token, { client_id: clientId, playbook_code: playbook, enabled: on, max_level: max }),
      `Đã ${on ? 'bật' : 'tắt'} ${playbook}.`,
      list.reload,
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const next = { client: validateClient(client), code: validatePlaybookCode(code) };
    setErrors(next);
    if (next.client || next.code) return;
    if (await apply(client, code.trim().toUpperCase(), enabled === '1', maxLevel, 'form')) setCode('');
  }

  return (
    <>
      <AuditOffNotice access={access} />
      <Card>
        <h3>Playbook theo khách</h3>
        {rows.length === 0 ? (
          <p data-testid="maa-empty">Chưa có playbook nào được cấu hình.</p>
        ) : (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Playbook">
              <thead>
                <tr>
                  <th>Khách</th>
                  <th>Playbook</th>
                  <th>Trạng thái</th>
                  <th>Mức tối đa</th>
                  <th>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td>{clientName(clients, row.client_id, row.client_name)}</td>
                    <td className="mono">{row.playbook_code}</td>
                    <td>
                      <ToneBadge view={row.enabled ? { label: 'Bật', tone: 'ok' } : { label: 'Tắt', tone: 'muted' }} />
                    </td>
                    <td>
                      <ToneBadge view={levelView(row.max_level)} />
                    </td>
                    <td>
                      {canEdit ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={write.busy !== ''}
                          onClick={() => void apply(row.client_id, row.playbook_code, !row.enabled, row.max_level, row.id)}
                        >
                          {row.enabled ? 'Tắt' : 'Bật'}
                        </Button>
                      ) : (
                        <span className="maa-sm muted">Chỉ xem</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
        <WriteResult error={write.error} done={write.done} />
      </Card>
      {canEdit ? (
        <Card>
          <h3>Thêm hoặc sửa playbook</h3>
          <form onSubmit={(event) => void submit(event)} noValidate className="maa-form">
            <FormField id="pb-client" label="Khách" error={errors.client}>
              <Select id="pb-client" value={client} error={Boolean(errors.client)} onChange={(e) => setClient(e.target.value)}>
                {clientOptions(clients)}
              </Select>
            </FormField>
            <FormField id="pb-code" label="Mã playbook" error={errors.code} hint="Ví dụ PB-01">
              <Input id="pb-code" value={code} error={Boolean(errors.code)} onChange={(e) => setCode(e.target.value)} />
            </FormField>
            <FormField id="pb-enabled" label="Trạng thái">
              <Select id="pb-enabled" value={enabled} onChange={(e) => setEnabled(e.target.value)}>
                <option value="1">Bật</option>
                <option value="0">Tắt</option>
              </Select>
            </FormField>
            <FormField id="pb-max" label="Mức tối đa">
              <Select id="pb-max" value={maxLevel} onChange={(e) => setMaxLevel(e.target.value)}>
                {levels.map((item) => (
                  <option key={item} value={item}>
                    {levelView(item).label}
                  </option>
                ))}
              </Select>
            </FormField>
            <div className="maa-row">
              <Button type="submit" size="sm" disabled={write.busy !== ''}>
                Lưu playbook
              </Button>
            </div>
          </form>
        </Card>
      ) : null}
    </>
  );
}

/* ---------- Ghim ---------- */

function PinsTab() {
  const list = useLoader(fetchPins, true, 'pins');
  const write = useWrite();
  const [client, setClient] = useState('');
  const [objectId, setObjectId] = useState('');
  const [until, setUntil] = useState('');
  const [errors, setErrors] = useState<{ client?: string; object?: string; until?: string }>({});
  if (list.loading && !list.data) return <p>Đang tải…</p>;
  if (list.failure) return <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="danh sách ghim" />;
  if (!list.data) return null;
  const { rows, clients, access } = list.data;
  const canWrite = access.can_write_pins && access.audit_log_enabled;

  async function submit(event: FormEvent) {
    event.preventDefault();
    const next = { client: validateClient(client), object: validateObjectId(objectId), until: validateUntil(until) };
    setErrors(next);
    if (next.client || next.object || next.until) return;
    const ok = await write.run(
      'form',
      (token) => addPin(token, { client_id: client, object_id: objectId.trim(), until_at: until ? new Date(until).toISOString() : null }),
      'Đã ghim đối tượng. Agent sẽ không đụng tới đối tượng này.',
      list.reload,
    );
    if (ok) {
      setObjectId('');
      setUntil('');
    }
  }

  return (
    <>
      <AuditOffNotice access={access} />
      <Card>
        <h3>Đối tượng đang ghim</h3>
        {rows.length === 0 ? (
          <p data-testid="maa-empty">Chưa có đối tượng nào đang được ghim.</p>
        ) : (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Đối tượng đang ghim">
              <thead>
                <tr>
                  <th>Khách</th>
                  <th>Đối tượng</th>
                  <th>Ghim đến</th>
                  <th>Ghim lúc</th>
                  <th>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td>{clientName(clients, row.client_id, row.client_name)}</td>
                    <td className="mono">{row.object_id}</td>
                    <td>{row.until_at ? formatDateTime(row.until_at) : 'Không thời hạn'}</td>
                    <td>{formatDateTime(row.created_at)}</td>
                    <td>
                      {canWrite ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={write.busy !== ''}
                          onClick={() => void write.run(row.id, (token) => endPin(token, row.id), 'Đã bỏ ghim.', list.reload)}
                        >
                          Bỏ ghim
                        </Button>
                      ) : (
                        <span className="maa-sm muted">Chỉ xem</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
        <WriteResult error={write.error} done={write.done} />
      </Card>
      {canWrite ? (
        <Card>
          <h3>Ghim đối tượng</h3>
          <form onSubmit={(event) => void submit(event)} noValidate className="maa-form">
            <FormField id="pin-client" label="Khách" error={errors.client}>
              <Select id="pin-client" value={client} error={Boolean(errors.client)} onChange={(e) => setClient(e.target.value)}>
                {clientOptions(clients)}
              </Select>
            </FormField>
            <FormField id="pin-object" label="Mã đối tượng (chiến dịch, nhóm, quảng cáo)" error={errors.object}>
              <Input id="pin-object" value={objectId} error={Boolean(errors.object)} onChange={(e) => setObjectId(e.target.value)} />
            </FormField>
            <FormField id="pin-until" label="Ghim đến (để trống nếu không thời hạn)" error={errors.until}>
              <Input id="pin-until" type="datetime-local" value={until} error={Boolean(errors.until)} onChange={(e) => setUntil(e.target.value)} />
            </FormField>
            <div className="maa-row">
              <Button type="submit" size="sm" disabled={write.busy !== ''}>
                Ghim
              </Button>
            </div>
          </form>
        </Card>
      ) : null}
    </>
  );
}

/* ---------- Tham số (chỉ đọc) ---------- */

function ParamsTab() {
  const list = useLoader(fetchParams, true, 'params');
  const [filter, setFilter] = useState('');
  const [group, setGroup] = useState('');
  const groups = useMemo(() => groupParams(list.data ?? [], ''), [list.data]);
  const shown = useMemo(() => groupParams(list.data ?? [], filter, group), [list.data, filter, group]);
  if (list.loading && !list.data) return <p>Đang tải…</p>;
  if (list.failure) return <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="tham số" />;
  if (!list.data) return null;
  const unset = list.data.filter((row) => row.value === null).length;
  const count = shown.reduce((sum, item) => sum + item.rows.length, 0);
  return (
    <Card>
      <h3>Tham số chính sách</h3>
      <p className="maa-sub muted">
        Chỉ đọc. Giá trị lấy từ <span className="maa-param">policy_params</span>; chỗ nào spec chưa nêu số thì ghi "Chưa chốt"
        kèm câu hỏi cho chủ sở hữu, không tự điền.
      </p>
      <div className="maa-grid maa-grid--3 maa-summary-grid">
        <StatCard value={list.data.length} label="Tham số" accent="sky" />
        <StatCard value={unset} label="Chưa chốt" accent="warm" />
        <StatCard value={list.data.length - unset} label="Có giá trị" accent="won" />
      </div>
      <div className="maa-form maa-form--inline">
        <FormField id="param-filter" label="Tìm tham số" hint="Tìm theo tên, giá trị hoặc nguồn">
          <Input id="param-filter" type="search" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </FormField>
        <FormField id="param-group" label="Nhóm">
          <Select id="param-group" value={group} onChange={(e) => setGroup(e.target.value)}>
            <option value="">Tất cả nhóm ({groups.length})</option>
            {groups.map((item) => (
              <option key={item.group} value={item.group}>
                {item.group}. ({item.rows.length})
              </option>
            ))}
          </Select>
        </FormField>
      </div>
      <p className="maa-sm muted" data-testid="maa-param-count">
        {count} tham số trong {shown.length} nhóm
      </p>
      {shown.length === 0 ? (
        <p data-testid="maa-empty">Không có tham số nào khớp.</p>
      ) : (
        shown.map((item) => (
          <section key={item.group} className="maa-param-group" data-testid="maa-param-group" aria-label={`Nhóm ${item.group}`}>
            <h4 className="maa-param-group__title">
              <span className="maa-param">{item.group}.</span> <span className="maa-sm muted">{item.rows.length} tham số</span>
            </h4>
            <div className="data-table-wrap data-table-wrap--scroll-only">
              <Table className="data-table maa-settings-table" aria-label={`Tham số nhóm ${item.group}`}>
                <thead>
                  <tr>
                    <th>Tham số</th>
                    <th>Giá trị</th>
                    <th>Nguồn</th>
                    <th>Trạng thái</th>
                  </tr>
                </thead>
                <tbody>
                  {item.rows.map((row) => (
                    <tr key={row.key}>
                      <td className="mono">{row.key}</td>
                      <td className="mono">{showValue(row.value)}</td>
                      <td>{showValue(row.source)}</td>
                      <td>
                        <ToneBadge view={paramStatusView(row.status)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          </section>
        ))
      )}
    </Card>
  );
}

/* ---------- Vai trò (chỉ đọc) ---------- */

function RolesTab() {
  const list = useLoader(fetchRoles, true, 'roles');
  if (list.loading && !list.data) return <p>Đang tải…</p>;
  if (list.failure) return <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="vai trò" />;
  if (!list.data) return null;
  const { templates, assignments } = list.data;
  return (
    <>
      <OpenQuestion>
        <b>Chờ chủ sở hữu chốt</b>
        <span>
          Bảng quyền R2/R3/R4 và tên quyền (Q-N10) chưa chốt. Bảng dưới là cấu hình hiện tại, chỉ đọc; đổi quyền sửa ở một
          chỗ trong mã nguồn (<span className="maa-param">TENANT_ROLE_TEMPLATES</span>).
        </span>
      </OpenQuestion>
      <Card>
        <h3>Quyền theo vai trò</h3>
        {templates.length === 0 ? (
          <p data-testid="maa-empty">Chưa có vai trò nào.</p>
        ) : (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Quyền theo vai trò">
              <thead>
                <tr>
                  <th>Vai trò</th>
                  <th>Quyền Meta Ads Agent</th>
                </tr>
              </thead>
              <tbody>
                {templates.map((row) => (
                  <tr key={row.role_code}>
                    <td className="mono">{row.role_code}</td>
                    <td>
                      <div className="maa-chips">
                        {row.caps.length === 0 ? <span className="maa-sm muted">Không có</span> : null}
                        {row.caps.map((cap) => (
                          <Chip key={cap} className="maa-param">
                            {cap}
                          </Chip>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </Card>
      <Card>
        <h3>Người được gán vai trò</h3>
        {assignments.length === 0 ? (
          <p data-testid="maa-empty-assign">Chưa có ai được gán vai trò.</p>
        ) : (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Người được gán vai trò">
              <thead>
                <tr>
                  <th>Người dùng</th>
                  <th>Vai trò</th>
                </tr>
              </thead>
              <tbody>
                {assignments.map((row, index) => (
                  <tr key={`${row.role_code}-${index}`}>
                    <td>{row.display_name}</td>
                    <td className="mono">{row.role_code}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </Card>
    </>
  );
}

/* ---------- LLM (chỉ đọc, không có chỗ chọn mô hình) ---------- */

function LlmStateNotice({ state }: { state: LlmCapState }) {
  if (state === 'warn') {
    return (
      <div className="maa-callout maa-callout--warn" role="status" data-testid="maa-llm-warn">
        <b>Sắp chạm hạn mức</b>
        <span>Chi phí LLM của tenant đã qua ngưỡng cảnh báo.</span>
      </div>
    );
  }
  if (state === 'light_only') {
    return (
      <div className="maa-callout maa-callout--warn" role="status" data-testid="maa-llm-light">
        <b>Chỉ dùng mô hình nhẹ</b>
        <span>Đã qua ngưỡng tiết kiệm: mọi lời gọi chuyển sang mô hình nhẹ do hệ thống cố định.</span>
      </div>
    );
  }
  if (state === 'stopped') {
    return (
      <div className="maa-callout maa-callout--danger" role="alert" data-testid="maa-llm-stopped">
        <b>Đã dừng gọi mô hình</b>
        <span>Chạm trần chi phí (CB-06). Cảnh báo được gửi cho Admin trong ứng dụng; không có lời gọi mới tới khi sang kỳ mới.</span>
      </div>
    );
  }
  if (state === null) {
    return (
      <div className="maa-callout maa-callout--info" role="status" data-testid="maa-llm-unset">
        <b>Trạng thái hạn mức: {NOT_SET}</b>
        <span>Thiếu trần hoặc ngưỡng trong policy_params nên chưa tính được.</span>
      </div>
    );
  }
  return null;
}

function LlmTab() {
  const list = useLoader(fetchLlm, true, 'llm');
  if (list.loading && !list.data) return <p>Đang tải…</p>;
  if (list.failure) return <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="chi phí LLM" />;
  if (!list.data) return null;
  const { month_total_usd: total, by_role: byRole, caps, thresholds, tenant, state, role_quotas: roleQuotas } = list.data;
  return (
    <>
      <OpenQuestion>
        <b>Không có chỗ chọn mô hình</b>
        <span>Mô hình do hệ thống cố định. Trang này chỉ hiện chi phí tháng này và hạn mức đang áp dụng.</span>
      </OpenQuestion>
      <LlmStateNotice state={state} />
      <Card>
        <h3>Ngưỡng hạn mức</h3>
        <ul className="maa-list" data-testid="maa-llm-thresholds">
          <li>
            Từ <b>{percent(thresholds.warn)}</b> (<span className="maa-param">llm.cap_warn_ratio</span>): cảnh báo.
          </li>
          <li>
            Từ <b>{percent(thresholds.light_only)}</b> (<span className="maa-param">llm.cap_light_only_ratio</span>): chỉ dùng mô hình
            nhẹ (<span className="maa-param">agents.model_routing.light</span>).
          </li>
          <li>
            Từ <b>{percent(thresholds.stop)}</b> (<span className="maa-param">llm.cap_stop_ratio</span>): dừng gọi mô hình và báo
            Admin.
          </li>
        </ul>
        {tenant.length === 0 ? null : (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Mức dùng của tenant">
              <thead>
                <tr>
                  <th>Hạn mức tenant</th>
                  <th>Đã dùng (USD)</th>
                  <th>Trần (USD)</th>
                  <th>Tỷ lệ</th>
                  <th>Trạng thái</th>
                </tr>
              </thead>
              <tbody>
                {tenant.map((row) => (
                  <tr key={row.key}>
                    <td>{row.key === 'tenant_day' ? 'Hôm nay' : 'Tháng này'}</td>
                    <td className="mono">{row.spent_usd}</td>
                    <td className="mono">{showValue(row.cap_usd)}</td>
                    <td className="mono">{percent(row.ratio)}</td>
                    <td>
                      <ToneBadge view={llmStateView(row.state)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </Card>
      <Card>
        <h3>Hạn mức chat theo vai trò (mỗi người, mỗi tháng)</h3>
        {roleQuotas === null ? (
          <p data-testid="maa-role-quota-unset">
            {NOT_SET} (<span className="maa-param">agents.role_monthly_cap_usd</span> chưa có).
          </p>
        ) : (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Hạn mức chat theo vai trò">
              <thead>
                <tr>
                  <th>Vai trò</th>
                  <th>Hạn mức (USD)</th>
                  <th>Người dùng nhiều nhất (USD)</th>
                  <th>Số người đã dùng</th>
                  <th>Trạng thái</th>
                </tr>
              </thead>
              <tbody>
                {roleQuotas.map((row) => (
                  <tr key={row.role}>
                    <td className="mono">{row.role}</td>
                    <td className="mono">{showValue(row.cap_usd)}</td>
                    <td className="mono">{row.top_user_usd}</td>
                    <td>{row.users}</td>
                    <td>
                      <ToneBadge view={llmStateView(row.state)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </Card>
      <div className="maa-grid maa-grid--3 maa-summary-grid">
        <StatCard value={total === null ? NOT_SET : `$${total}`} label="Chi phí LLM tháng này" accent="iris" />
        <StatCard value={byRole.reduce((sum, row) => sum + row.calls, 0)} label="Số lần gọi" accent="sky" />
        <StatCard value={byRole.reduce((sum, row) => sum + row.tokens, 0)} label="Token" accent="cold" />
      </div>
      <Card>
        <h3>Chi phí theo vai trò LLM</h3>
        {byRole.length === 0 ? (
          <p data-testid="maa-empty">Tháng này chưa có chi phí LLM nào được ghi.</p>
        ) : (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Chi phí LLM theo vai trò">
              <thead>
                <tr>
                  <th>Vai trò LLM</th>
                  <th>Loại dùng</th>
                  <th>Số lần gọi</th>
                  <th>Token</th>
                  <th>Chi phí (USD)</th>
                </tr>
              </thead>
              <tbody>
                {byRole.map((row) => (
                  <tr key={`${row.role_name}-${row.usage_kind}`}>
                    <td className="mono">{row.role_name}</td>
                    <td>{row.usage_kind}</td>
                    <td>{row.calls}</td>
                    <td>{row.tokens}</td>
                    <td className="mono">{row.cost_usd}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </Card>
      <Card>
        <h3>Hạn mức đang áp dụng</h3>
        {caps.length === 0 ? (
          <p>{NOT_SET}</p>
        ) : (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Hạn mức LLM">
              <thead>
                <tr>
                  <th>Hạn mức</th>
                  <th>Giá trị</th>
                  <th>Trạng thái</th>
                </tr>
              </thead>
              <tbody>
                {caps.map((row) => (
                  <tr key={row.key}>
                    <td className="mono">{row.key}</td>
                    <td className="mono">{showValue(row.value)}</td>
                    <td>
                      <ToneBadge view={paramStatusView(row.status)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </Card>
    </>
  );
}

/* ---------- Trang ---------- */

function Body() {
  const overview = useLoader(fetchSettingsOverview, true, 'overview');
  const [tab, setTab] = useState<TabId>('autonomy');
  if (overview.loading && !overview.data) return <p>Đang tải…</p>;
  if (overview.failure) return <FailureNotice failure={overview.failure} onRetry={() => void overview.reload()} subject="cài đặt agent" />;
  if (!overview.data) return null;
  const { access, llm_flag_enabled: llmOn } = overview.data;
  const items: Array<{ id: TabId; label: string }> = [
    { id: 'autonomy', label: 'Mức tự chủ' },
    { id: 'playbooks', label: 'Playbook' },
    { id: 'pins', label: 'Ghim' },
    { id: 'params', label: 'Tham số' },
  ];
  if (access.can_view_roles) items.push({ id: 'roles', label: 'Vai trò' });
  if (llmOn && access.can_view_llm) items.push({ id: 'llm', label: 'LLM' });
  const active: TabId = items.some((item) => item.id === tab) ? tab : 'autonomy';
  return (
    <>
      <div className="maa-callout maa-callout--info" role="note" data-testid="maa-not-executed">
        <b>Cài đặt chỉ ảnh hưởng đề xuất</b>
        <span>Thay đổi ở đây không gửi gì lên Meta. Mỗi thay đổi được ghi vào nhật ký audit kèm người thực hiện.</span>
      </div>
      <Tabs className="maa-tabs" value={active} onChange={(id) => setTab(id as TabId)} items={items} />
      {active === 'autonomy' ? <AutonomyTab /> : null}
      {active === 'playbooks' ? <PlaybooksTab /> : null}
      {active === 'pins' ? <PinsTab /> : null}
      {active === 'params' ? <ParamsTab /> : null}
      {active === 'roles' ? <RolesTab /> : null}
      {active === 'llm' ? <LlmTab /> : null}
    </>
  );
}

export function SettingsScreen() {
  return (
    <MetaAgentPageShell
      title="Cài đặt agent"
      subtitle="Mức tự chủ, playbook, ghim, tham số, vai trò và chi phí LLM"
      featureEnabled={metaAgentSettingsEnabled()}
      featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_SETTINGS_ENABLED"
    >
      <Body />
    </MetaAgentPageShell>
  );
}
