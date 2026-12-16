'use client';

import { useState } from 'react';
import { Card, Select, StatCard, Table } from '@rnosai/ui';
import { dictionarySummary, fetchPreflight, ruleResults, showValue, verdictView } from '@/lib/meta-agent/console';
import { metaAgentPreflightEnabled } from '@/lib/meta-agent/flags';
import { formatDateTime, maskPii, NOT_SET } from '@/lib/meta-agent/recommendations';
import { FailureNotice, FormField, OpenQuestion, useLoader } from './console-parts';
import { MetaAgentPageShell } from './MetaAgentPageShell';
import { ToneBadge } from './recommendation-parts';

const VERDICTS = ['PASS', 'WARN', 'BLOCK'];

function Body() {
  const [client, setClient] = useState('');
  const [verdict, setVerdict] = useState('');
  const key = `${client}|${verdict}`;
  const list = useLoader((token) => fetchPreflight(token, { client_id: client, verdict }), true, key);

  if (list.loading && !list.data) return <p>Đang tải…</p>;
  if (list.failure && !list.data) {
    return <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="kết quả pre-flight" />;
  }
  if (!list.data) return null;
  const { checks, summary, config, dictionary, clients, access } = list.data;
  const count = (name: string) => summary[name] ?? 0;
  const nameOf = (id: string, name: string | null) => (name ?? '').trim() || clients.find((c) => c.id === id)?.name || `Khách ${id.slice(0, 8)}`;

  return (
    <>
      <div className="maa-callout maa-callout--info" role="note" data-testid="maa-not-executed">
        <b>Chỉ xem kết quả kiểm tra</b>
        <span>
          Pre-flight kiểm tra nội dung trước khi gửi. Luật chạy ở bộ máy Python; trang này chỉ hiện kết quả đã có. Không có
          gì được gửi lên Meta.
        </span>
      </div>
      <OpenQuestion>
        <b>Chưa có trên trang này</b>
        <span>Khai báo cấu hình khách và duyệt từ điển chưa mở ở C20. Ngành, tên miền và địa điểm chưa khai báo hiện "Chưa chốt".</span>
      </OpenQuestion>
      <div className="maa-grid maa-grid--4 maa-summary-grid">
        <StatCard value={count('PASS')} label="PASS" accent="won" />
        <StatCard value={count('WARN')} label="WARN" accent="warm" />
        <StatCard value={count('BLOCK')} label="BLOCK" accent="hot" />
        <StatCard value={config.length} label="Khách đã có cấu hình" accent="sky" />
      </div>
      <Card>
        <h3>Kết quả kiểm tra</h3>
        <div className="maa-form maa-form--inline">
          <FormField id="pf-client" label="Khách">
            <Select id="pf-client" value={client} onChange={(e) => setClient(e.target.value)}>
              <option value="">Tất cả khách được xem</option>
              {clients.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </Select>
          </FormField>
          <FormField id="pf-verdict" label="Kết quả">
            <Select id="pf-verdict" value={verdict} onChange={(e) => setVerdict(e.target.value)}>
              <option value="">Tất cả</option>
              {VERDICTS.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </Select>
          </FormField>
        </div>
        {list.failure ? <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="kết quả pre-flight" /> : null}
        {checks.length === 0 && !list.failure ? (
          <p data-testid="maa-empty">Chưa có kết quả pre-flight nào{client || verdict ? ' khớp bộ lọc' : ''}.</p>
        ) : null}
        {checks.length > 0 ? (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Kết quả pre-flight">
              <thead>
                <tr>
                  <th>Khách</th>
                  <th>Đối tượng</th>
                  <th>Bộ luật</th>
                  <th>Kết quả</th>
                  <th>Luật</th>
                  <th>Kiểm tra lúc</th>
                </tr>
              </thead>
              <tbody>
                {checks.map((row) => (
                  <tr key={row.id}>
                    <td>{nameOf(row.client_id, row.client_name)}</td>
                    <td className="mono">{maskPii(row.object_ref) || NOT_SET}</td>
                    <td className="mono">{showValue(row.ruleset_version)}</td>
                    <td>
                      <ToneBadge view={verdictView(row.verdict)} />
                    </td>
                    <td>
                      <div className="maa-chips">
                        {ruleResults(row.results).length === 0 ? <span className="maa-sm muted">{NOT_SET}</span> : null}
                        {ruleResults(row.results).map((item) => (
                          <span key={`${item.rule}-${item.verdict}`} className="maa-sm">
                            <span className="maa-param">{maskPii(item.rule)}</span> <ToneBadge view={verdictView(item.verdict)} />
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>{formatDateTime(row.checked_at)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        ) : null}
      </Card>
      <Card>
        <h3>Cấu hình pre-flight theo khách</h3>
        <p className="maa-sub muted">
          {access.scope === 'tenant' ? 'Mọi khách trong tenant.' : 'Chỉ các khách bạn được phân công.'} Từ điển chỉ hiện số
          lượng, không hiện nội dung.
        </p>
        {config.length === 0 ? (
          <p data-testid="maa-empty-config">Chưa có khách nào khai báo cấu hình pre-flight.</p>
        ) : (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Cấu hình pre-flight">
              <thead>
                <tr>
                  <th>Khách</th>
                  <th>Ngành</th>
                  <th>Trạng thái</th>
                  <th>Số tên miền</th>
                  <th>Số địa điểm</th>
                  <th>Từ điển (theo mức)</th>
                </tr>
              </thead>
              <tbody>
                {config.map((row) => (
                  <tr key={row.client_id}>
                    <td>{nameOf(row.client_id, row.client_name)}</td>
                    <td>{showValue(row.industry)}</td>
                    <td>{showValue(row.status)}</td>
                    <td>{showValue(row.domain_count)}</td>
                    <td>{showValue(row.location_count)}</td>
                    <td>{dictionarySummary(row.client_id, dictionary)}</td>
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

export function PreflightScreen() {
  return (
    <MetaAgentPageShell
      title="Pre-flight"
      subtitle="Kết quả kiểm tra nội dung quảng cáo trước khi gửi"
      featureEnabled={metaAgentPreflightEnabled()}
      featureFlagName="NEXT_PUBLIC_PTT_META_AGENT_PREFLIGHT_ENABLED"
    >
      <Body />
    </MetaAgentPageShell>
  );
}
