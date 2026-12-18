'use client';

import { useState } from 'react';
import { Button, Card, Select, StatCard, Table } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { consoleErrorText, fetchAuditFull, fetchAuditPdf, severityView, showValue } from '@/lib/meta-agent/console';
import { metaAgentAuditFullEnabled } from '@/lib/meta-agent/flags';
import { formatDateTime, maskPii, NOT_SET } from '@/lib/meta-agent/recommendations';
import { FailureNotice, FormField, useLoader } from './console-parts';
import { ToneBadge } from './recommendation-parts';

const SEVERITIES: Array<[string, string]> = [
  ['critical', 'Nghiêm trọng'],
  ['high', 'Cao'],
  ['medium', 'Trung bình'],
  ['low', 'Thấp'],
  ['info', 'Thông tin'],
];

function PanelBody() {
  const [severity, setSeverity] = useState('');
  const list = useLoader((token) => fetchAuditFull(token, { severity }), true, severity);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState('');

  async function downloadPdf() {
    const token = getAccessToken();
    if (!token) {
      setPdfError('Chưa đăng nhập. Đăng nhập lại.');
      return;
    }
    setPdfBusy(true);
    setPdfError('');
    try {
      const blob = await fetchAuditPdf(token, { severity });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'meta-audit.pdf';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setPdfError(consoleErrorText(error, 'Không tạo được PDF.'));
    } finally {
      setPdfBusy(false);
    }
  }

  if (list.loading && !list.data) return <p>Đang tải…</p>;
  if (list.failure && !list.data) {
    return <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="luật AUD đầy đủ" />;
  }
  if (!list.data) return null;
  const { findings, health, truncated, access } = list.data;
  const unconfigured = findings.filter((row) => row.unconfigured).length;
  return (
    <>
      <div className="maa-grid maa-grid--3 maa-summary-grid">
        <StatCard value={findings.length} label="Phát hiện" accent="sky" />
        <StatCard value={unconfigured} label="Luật chưa có ngưỡng" accent="warm" />
        <StatCard value={health?.score ? showValue(health.score) : NOT_SET} label={`Điểm sức khoẻ${health?.rank_label ? ` · ${health.rank_label}` : ''}`} accent="won" />
      </div>
      <Card>
        <div className="maa-row">
          <FormField id="aud-severity" label="Mức độ">
            <Select id="aud-severity" value={severity} onChange={(e) => setSeverity(e.target.value)}>
              <option value="">Tất cả</option>
              {SEVERITIES.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </FormField>
          <span className="maa-sp" />
          {access.can_export ? (
            <Button variant="secondary" size="sm" disabled={pdfBusy} onClick={() => void downloadPdf()}>
              Tải PDF
            </Button>
          ) : null}
        </div>
        {!access.audit_log_enabled ? (
          <p className="maa-sm muted" data-testid="maa-pdf-audit-off">
            Chưa tải được PDF: mỗi lần xuất phải ghi nhật ký audit, mà nhật ký đang tắt.
          </p>
        ) : null}
        {pdfError ? (
          <p className="error" role="alert" data-testid="maa-pdf-error">
            {pdfError}
          </p>
        ) : null}
        {list.failure ? <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="luật AUD đầy đủ" /> : null}
        {findings.length === 0 && !list.failure ? <p data-testid="maa-empty">Chưa có phát hiện AUD nào{severity ? ' ở mức này' : ''}.</p> : null}
        {findings.length > 0 ? (
          <div className="data-table-wrap data-table-wrap--scroll-only">
            <Table className="data-table maa-settings-table" aria-label="Phát hiện AUD đầy đủ">
              <thead>
                <tr>
                  <th>Mã</th>
                  <th>Mức độ</th>
                  <th>Đối tượng</th>
                  <th>Bằng chứng</th>
                  <th>Phát hiện lúc</th>
                </tr>
              </thead>
              <tbody>
                {findings.map((row) => (
                  <tr key={row.id}>
                    <td className="mono">{row.code}</td>
                    <td>
                      <ToneBadge view={severityView(row.severity)} />
                    </td>
                    <td className="mono">{showValue(maskPii(row.object_id))}</td>
                    <td>
                      {row.unconfigured ? (
                        <ToneBadge view={{ label: `${NOT_SET} (chưa cấu hình ngưỡng)`, tone: 'muted' }} />
                      ) : (
                        showValue(maskPii(row.evidence))
                      )}
                    </td>
                    <td>{formatDateTime(row.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        ) : null}
        {truncated ? <p className="maa-sm muted">Chỉ hiện 500 phát hiện mới nhất. Lọc theo mức độ để xem ít hơn.</p> : null}
      </Card>
    </>
  );
}

/** Khối "Luật AUD đầy đủ" (GĐ2 C20). Cờ riêng, mặc định tắt: tắt thì không dựng gì và không gọi API. */
export function AuditFullPanel() {
  if (!metaAgentAuditFullEnabled()) return null;
  return (
    <section className="maa-audit-full" aria-label="Luật AUD đầy đủ" data-testid="maa-audit-full">
      <h2 className="maa-section-title">Luật AUD đầy đủ</h2>
      <p className="maa-sub muted">
        Kết quả các luật AUD do bộ máy Python ghi. Luật chưa có ngưỡng từ spec hiện "Chưa chốt", không tính là đạt. Chỉ vai
        trò toàn tenant xem được.
      </p>
      <PanelBody />
    </section>
  );
}
