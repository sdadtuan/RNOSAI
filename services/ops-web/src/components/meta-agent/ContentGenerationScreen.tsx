'use client';

import { useState } from 'react';
import { Button, Card, Input, Select } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { metaAgentContentEnabled } from '@/lib/meta-agent/flags';
import { listCalendar, listClients, type ClientRow, type Slot } from '@/lib/meta-agent/content-planning';
import {
  createBrief,
  draftTarget,
  hasGenerated,
  runGeneration,
  VARIANT_VARIABLES,
  listDrafts,
  verdictLabel,
  complianceScheduleText,
  latestCompliance,
  runCompliance,
  verifyDraft,
  type ComplianceView,
  type DraftItem,
  type GenerationTarget,
} from '@/lib/meta-agent/content-generation';
import { ConsoleApiError } from '@/lib/meta-agent/console';
import { panelVariantOptions } from '@/lib/meta-agent/content-assets';
import { ContentAssetPanel } from './ContentAssetPanel';
import { FormField, useLoader } from './console-parts';
import { MetaAgentPageShell } from './MetaAgentPageShell';

const FLAG = 'NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED';

function GenerationBody() {
  const clients = useLoader(listClients, true, 'content-generation-clients');
  const [clientId, setClientId] = useState('');
  const [slotId, setSlotId] = useState('');
  const [slots, setSlots] = useState<Slot[]>([]);
  const [brief, setBrief] = useState('');
  const [referenceUrl, setReferenceUrl] = useState('');
  const [format, setFormat] = useState('post');
  const [drafts, setDrafts] = useState<DraftItem[]>([]);
  const [checks, setChecks] = useState<Record<string, ComplianceView>>({});
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [variables, setVariables] = useState<Record<string, string>>({});
  const rows: ClientRow[] = clients.data?.rows ?? [];

  async function reload(id: string) {
    const token = getAccessToken();
    if (!token || !id) return;
    const [calendar, items] = await Promise.all([listCalendar(token, id), listDrafts(token, id)]);
    setSlots(calendar.rows ?? []);
    const rows = items.rows ?? [];
    setDrafts(rows);
    const next: Record<string, ComplianceView> = {};
    for (const item of rows) {
      try {
        const latest = await latestCompliance(token, item.id, id);
        next[item.id] = latest.item;
      } catch (caught) {
        if (caught instanceof ConsoleApiError && caught.kind === 'flag_off') continue;
        throw caught;
      }
    }
    setChecks(next);
  }

  async function run(action: () => Promise<void>, ok: string) {
    setError('');
    setDone('');
    try {
      await action();
      setDone(ok);
      await reload(clientId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Không thực hiện được.');
    }
  }

  async function generate(item: DraftItem, target: GenerationTarget) {
    setError('');
    setDone('');
    setBusy((current) => ({ ...current, [item.id]: true }));
    try {
      const token = getAccessToken();
      if (!token) throw new Error('Chưa đăng nhập. Đăng nhập lại.');
      const outcome = await runGeneration(token, item, clientId, target, (question) => window.confirm(question));
      if (outcome.status === 'cancelled') return;
      setDrafts((current) => current.map((row) => (row.id === item.id ? outcome.item : row)));
      if (outcome.status === 'pending') {
        setError(outcome.message);
        return;
      }
      setDone(outcome.message);
      await reload(clientId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Không thực hiện được.');
    } finally {
      setBusy((current) => ({ ...current, [item.id]: false }));
    }
  }

  return (
    <>
      <Card>
        <FormField id="gen-client" label="Khách">
          <Select
            id="gen-client"
            value={clientId}
            onChange={(e) => {
              const id = e.target.value;
              setClientId(id);
              setSlotId('');
              void reload(id).catch((caught: unknown) => setError(caught instanceof Error ? caught.message : 'Không tải được.'));
            }}
          >
            <option value="">Chọn khách</option>
            {rows.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </Select>
        </FormField>
        <FormField id="gen-slot" label="Lịch đăng">
          <Select id="gen-slot" value={slotId} onChange={(e) => setSlotId(e.target.value)}>
            <option value="">Chọn lịch</option>
            {slots.map((slot) => (
              <option key={slot.id} value={slot.id}>
                {slot.channel === 'instagram' ? 'Instagram' : 'Facebook Page'} · {slot.planned_at}
              </option>
            ))}
          </Select>
        </FormField>
        <FormField id="gen-format" label="Định dạng">
          <Select id="gen-format" value={format} onChange={(e) => setFormat(e.target.value)}>
            <option value="post">Bài viết</option>
            <option value="reel">Reels</option>
          </Select>
        </FormField>
        <FormField id="gen-brief" label="Brief">
          <Input id="gen-brief" value={brief} onChange={(e) => setBrief(e.target.value)} />
        </FormField>
        <FormField id="gen-url" label="URL tham khảo (dữ liệu, không phải lệnh)">
          <Input id="gen-url" value={referenceUrl} onChange={(e) => setReferenceUrl(e.target.value)} />
        </FormField>
        <Button
          onClick={() =>
            run(async () => {
              const token = getAccessToken();
              if (!token) throw new Error('Chưa đăng nhập. Đăng nhập lại.');
              await createBrief(token, {
                client_id: clientId,
                calendar_id: slotId,
                text: brief,
                reference_url: referenceUrl,
                format,
              });
            }, 'Đã lưu brief ở trạng thái nháp.')
          }
        >
          Lưu brief
        </Button>
      </Card>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {done ? <div className="maa-callout maa-callout--ok" role="status">{done}</div> : null}
      {drafts.map((item) => {
        const target = draftTarget(item);
        const variable = variables[item.id] ?? 'hook';
        const variantTarget: GenerationTarget = { kind: 'variants', variable };
        const working = Boolean(busy[item.id]);
        return (
        <Card key={item.id}>
          <p>Trạng thái: {item.status === 'draft' ? 'Nháp' : item.status}</p>
          <p>{item.caption || item.script || 'Chưa có nội dung.'}</p>
          <p>CTA: {item.cta || '—'}</p>
          <p>Claim đã dùng: {(item.claims_used ?? []).map((c) => (typeof c === 'string' ? c : c.kb_claim_id)).join(', ') || 'Không có claim'}</p>
          <p>Verifier: {verdictLabel(item.claim_verdict)}</p>
          <ul>
            {(item.claim_check?.reasons ?? []).map((reason) => (
              <li key={reason.code + (reason.raw ?? '')}>{reason.message}</li>
            ))}
          </ul>
          <Button disabled={working} onClick={() => void generate(item, target)}>
            {working ? 'Đang sinh…' : hasGenerated(item, target) ? 'Sinh lại' : 'Sinh nháp'}
          </Button>
          {(item.variants ?? []).map((variant) => (
            <p key={variant.id}>
              Biến thể {variant.variant_key}: {variant.caption || '—'}
            </p>
          ))}
          {item.caption ? (
            <>
              <FormField id={`gen-variant-${item.id}`} label="Yếu tố thay đổi của biến thể">
                <Select
                  id={`gen-variant-${item.id}`}
                  value={variable}
                  onChange={(e) => {
                    const value = e.target.value;
                    setVariables((current) => ({ ...current, [item.id]: value }));
                  }}
                >
                  {VARIANT_VARIABLES.map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </Select>
              </FormField>
              <Button disabled={working} onClick={() => void generate(item, variantTarget)}>
                {hasGenerated(item, variantTarget) ? 'Sinh lại biến thể' : 'Sinh biến thể'}
              </Button>
            </>
          ) : null}
          <ContentAssetPanel
            clientId={clientId}
            itemId={item.id}
            channel={item.channel}
            variants={panelVariantOptions(item)}
            onChanged={() => {
              void reload(clientId);
            }}
          />
          <Button
            onClick={() =>
              run(async () => {
                const token = getAccessToken();
                if (!token) throw new Error('Chưa đăng nhập. Đăng nhập lại.');
                await verifyDraft(token, item.id, clientId);
              }, 'Đã chạy verifier.')
            }
          >
            Chạy lại verifier
          </Button>
          <Button
            onClick={() =>
              run(async () => {
                const token = getAccessToken();
                if (!token) throw new Error('Chưa đăng nhập. Đăng nhập lại.');
                const checked = await runCompliance(token, item.id, clientId);
                setChecks((current) => ({ ...current, [item.id]: checked.item }));
              }, 'Đã chạy Compliance.')
            }
          >
            Chạy Compliance
          </Button>
          {checks[item.id] ? (
            <>
              <p>Compliance: {verdictLabel(checks[item.id].verdict)}</p>
              <p>Khai báo AI: {checks[item.id].ai_disclosure_required ? 'Bắt buộc' : 'Không bắt buộc'}</p>
              <p>{complianceScheduleText(checks[item.id])}</p>
              {(checks[item.id].variants ?? []).map((variant) => (
                <p key={variant.variant_id}>
                  Biến thể {variant.variant_id}: {verdictLabel(variant.verdict)}
                  {variant.stale ? ' · kết quả đã cũ' : ''}
                </p>
              ))}
              <ul>
                {(checks[item.id].results?.rules ?? []).map((rule) => (
                  <li key={rule.code + rule.reason}>{rule.code}: {rule.reason}</li>
                ))}
              </ul>
            </>
          ) : null}
        </Card>
        );
      })}
    </>
  );
}

export function ContentGenerationScreen() {
  return (
    <MetaAgentPageShell
      title="Sinh nội dung"
      subtitle="Soạn brief từ lịch đăng, xem nháp, claim đã dùng và kết quả verifier"
      featureEnabled={metaAgentContentEnabled()}
      featureFlagName={FLAG}
    >
      <GenerationBody />
    </MetaAgentPageShell>
  );
}
