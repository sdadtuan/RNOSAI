'use client';

import { useState } from 'react';
import { acceptImplTask, addImplTaskLog, submitImplTask } from '@/lib/api';

export type ImplTaskAssigneeCapabilities = {
  can_accept?: boolean;
  can_log?: boolean;
  can_submit?: boolean;
};

export function ImplTaskAssigneeActions({
  token,
  taskId,
  capabilities,
  busy,
  onBusy,
  onDone,
  onError,
}: {
  token: string;
  taskId: number;
  capabilities?: ImplTaskAssigneeCapabilities;
  busy?: boolean;
  onBusy?: (v: boolean) => void;
  onDone?: (message: string) => void;
  onError?: (message: string) => void;
}) {
  const [panel, setPanel] = useState<'accept' | 'update' | null>(null);
  const [logNote, setLogNote] = useState('');
  const [logHours, setLogHours] = useState('');
  const [logUrl, setLogUrl] = useState('');
  const [evidence, setEvidence] = useState('');
  const [links, setLinks] = useState<string[]>([]);
  const [files, setFiles] = useState<Array<{ name: string; mime: string; data_base64: string }>>([]);

  const hoursOk = Number(logHours) > 0 && Number.isFinite(Number(logHours));
  const noteOk = evidence.trim().length > 0;
  const linkOk = links.some((link) => /^https?:\/\//i.test(link.trim()));
  const submitReady = hoursOk && noteOk && (linkOk || files.length > 0);

  const canUpdate = Boolean(capabilities?.can_log || capabilities?.can_submit);
  const updateLabel =
    capabilities?.can_log && capabilities?.can_submit ? 'Cập nhật / Nộp' : capabilities?.can_submit ? 'Nộp' : 'Cập nhật';

  async function run(fn: () => Promise<void>, okMsg: string) {
    onBusy?.(true);
    try {
      await fn();
      setPanel(null);
      setLogNote('');
      setLogHours('');
      setLogUrl('');
      setEvidence('');
      setLinks([]);
      setFiles([]);
      onDone?.(okMsg);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Lỗi thao tác');
    } finally {
      onBusy?.(false);
    }
  }

  if (!capabilities?.can_accept && !canUpdate) return null;

  return (
    <div className="impl-actions">
      <div className="impl-actions__bar">
        {capabilities?.can_accept ? (
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => setPanel(panel === 'accept' ? null : 'accept')}>
            Nhận việc
          </button>
        ) : null}
        {canUpdate ? (
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setPanel(panel === 'update' ? null : 'update')}>
            {updateLabel}
          </button>
        ) : null}
      </div>
      {panel === 'accept' ? (
        <div className="impl-actions__drawer">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => void run(() => acceptImplTask(token, taskId).then(() => undefined), 'Đã nhận việc')}
          >
            Xác nhận nhận việc
          </button>
        </div>
      ) : null}
      {panel === 'update' ? (
        <div className="impl-actions__drawer">
          <label className="impl-field">
            Số giờ đã làm
            <input
              type="number"
              step="0.25"
              min="0"
              aria-label="Số giờ đã làm"
              value={logHours}
              onChange={(e) => setLogHours(e.target.value)}
            />
          </label>
          <label className="impl-field">
            Tiến độ / vướng mắc
            <input value={logNote} onChange={(e) => setLogNote(e.target.value)} />
          </label>
          <label className="impl-field">
            Link
            <input value={logUrl} onChange={(e) => setLogUrl(e.target.value)} placeholder="https://" />
          </label>
          {capabilities?.can_log ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={() =>
                void run(
                  () =>
                    addImplTaskLog(token, taskId, {
                      log_type: Number(logHours) > 0 ? 'hours' : logNote.trim() ? 'blocker' : 'progress',
                      note: logNote,
                      hours: Number(logHours) || undefined,
                      url: logUrl.trim() || undefined,
                    }).then(() => undefined),
                  'Đã ghi tiến độ',
                )
              }
            >
              Lưu cập nhật
            </button>
          ) : null}
          {capabilities?.can_submit ? (
            <>
              <label className="impl-field">
                Mô tả
                <textarea rows={3} aria-label="Mô tả" value={evidence} onChange={(e) => setEvidence(e.target.value)} />
              </label>
              <label className="impl-field">
                Tệp
                <input
                  type="file"
                  multiple
                  aria-label="Tệp đính kèm"
                  onChange={(e) => {
                    const picked = [...(e.target.files ?? [])];
                    e.target.value = '';
                    if (picked.length > 10) {
                      onError?.('Tối đa 10 tệp đính kèm mỗi lần gửi.');
                      return;
                    }
                    if (picked.some((file) => file.size > 10 * 1024 * 1024)) {
                      onError?.('Mỗi tệp đính kèm tối đa 10 MB.');
                      return;
                    }
                    void Promise.all(picked.map(readFileBase64))
                      .then((encoded) => {
                        setFiles(
                          picked.map((file, index) => ({
                            name: file.name,
                            mime: file.type || 'application/octet-stream',
                            data_base64: encoded[index] ?? '',
                          })),
                        );
                      })
                      .catch(() => onError?.('Không đọc được tệp'));
                  }}
                />
              </label>
              {files.length ? (
                <div className="impl-inline-actions">
                  {files.map((file) => (
                    <span key={file.name} className="impl-pill">
                      {file.name}
                    </span>
                  ))}
                </div>
              ) : null}
              {links.map((link, index) => (
                <div key={index} className="impl-inline-actions">
                  <input
                    aria-label={`Link ${index + 1}`}
                    value={link}
                    placeholder="https://"
                    onChange={(e) => setLinks(links.map((item, i) => (i === index ? e.target.value : item)))}
                  />
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setLinks(links.filter((_, i) => i !== index))}>
                    Xóa
                  </button>
                </div>
              ))}
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setLinks([...links, ''])}>
                Thêm link
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || !submitReady}
                onClick={() => {
                  if (!submitReady) return;
                  void run(
                    () =>
                      submitImplTask(token, taskId, {
                        evidence_note: evidence.trim(),
                        evidence_links: links.map((link) => link.trim()).filter((link) => /^https?:\/\//i.test(link)),
                        hours: Number(logHours),
                        note: logNote.trim() || undefined,
                        url: logUrl.trim() || undefined,
                        attachments: files,
                      }).then(() => undefined),
                    'Đã nộp sản phẩm',
                  );
                }}
              >
                Nộp
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result ?? '');
      const comma = raw.indexOf(',');
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
    };
    reader.onerror = () => reject(new Error('Không đọc được tệp'));
    reader.readAsDataURL(file);
  });
}
