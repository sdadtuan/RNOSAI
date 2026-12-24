'use client';

import { useEffect, useState } from 'react';
import { Button, Input, Select } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import {
  assetErrorText,
  checklistReady,
  createAssetJob,
  cropAsset,
  getAssetJob,
  importAsset,
  importPayload,
  listAssets,
  placementWarning,
  previewAsset,
  reviewAsset,
  selectAsset,
  type AssetRow,
} from '@/lib/meta-agent/content-assets';
import { ConsoleApiError } from '@/lib/meta-agent/console';

const CHECKS = [
  ['hands_face_ok', 'Tay và mặt ổn'],
  ['text_ok', 'Chữ trên hình và chính tả ổn'],
  ['logo_ok', 'Logo ổn'],
  ['figures_ok', 'Số liệu khớp'],
] as const;

export function AssetCheckRadios({
  name,
  value,
  onPick,
}: {
  name: string;
  value: boolean | null | undefined;
  onPick: (next: boolean) => void;
}) {
  return (
    <>
      <label>
        <input type="radio" name={name} checked={value === true} onChange={() => onPick(true)} />
        Đạt
      </label>
      <label>
        <input type="radio" name={name} checked={value === false} onChange={() => onPick(false)} />
        Không đạt
      </label>
    </>
  );
}

export function ContentAssetPanel({
  clientId,
  itemId,
  channel,
  variants = [],
  onChanged,
}: {
  clientId: string;
  itemId: string;
  channel: string | null;
  variants?: { id: string; label: string }[];
  onChanged: () => void;
}) {
  const [hidden, setHidden] = useState(false);
  const [rows, setRows] = useState<AssetRow[]>([]);
  const [prompt, setPrompt] = useState('');
  const [negative, setNegative] = useState('');
  const [kind, setKind] = useState('still_image');
  const [variantId, setVariantId] = useState('');
  const [anchor, setAnchor] = useState('center');
  const [origin, setOrigin] = useState<'real' | 'designer'>('real');
  const [hasPerson, setHasPerson] = useState(false);
  const [realEstate, setRealEstate] = useState(false);
  const [designer3d, setDesigner3d] = useState(false);
  const [talent, setTalent] = useState('');
  const [job, setJob] = useState('');
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState<Record<string, string>>({});
  const [answers, setAnswers] = useState<Record<string, Record<string, boolean | null>>>({});

  function note(caught: unknown, fallback: string) {
    setMessage(caught instanceof Error ? assetErrorText(caught.message) : fallback);
  }

  async function load() {
    const token = getAccessToken();
    if (!token) return;
    try {
      const listed = await listAssets(token, itemId, clientId);
      setRows(listed.rows ?? []);
      setHidden(false);
    } catch (caught) {
      if (caught instanceof ConsoleApiError && (caught.kind === 'flag_off' || caught.status === 404)) {
        setHidden(true);
        return;
      }
      note(caught, 'Không tải được asset.');
    }
  }

  useEffect(() => {
    void load();
  }, [clientId, itemId]);

  if (hidden) return null;

  return (
    <div>
      <p>Asset ảnh và video</p>
      <p>Sau khi đổi asset, kết quả Compliance cũ không còn dùng được. Ảnh thuộc diện minh họa cần thêm chữ vào caption.</p>
      <Select id={`kind-${itemId}`} value={kind} onChange={(event) => setKind(event.target.value)}>
        <option value="still_image">Ảnh tĩnh</option>
        <option value="image_edit">Sửa ảnh</option>
        <option value="short_video">Video ngắn</option>
        <option value="text_overlay">Chữ trên ảnh</option>
      </Select>
      <Select id={`variant-${itemId}`} value={variantId} onChange={(event) => setVariantId(event.target.value)}>
        <option value="">Bài gốc</option>
        {variants.map((variant) => (
          <option key={variant.id} value={variant.id}>{variant.label}</option>
        ))}
      </Select>
      <Input id={`prompt-${itemId}`} value={prompt} onChange={(event) => setPrompt(event.target.value)} />
      <Input id={`negative-${itemId}`} value={negative} onChange={(event) => setNegative(event.target.value)} />
      <Button
        onClick={async () => {
          const token = getAccessToken();
          if (!token) return;
          try {
            const created = await createAssetJob(token, {
              client_id: clientId,
              item_id: itemId,
              job_kind: kind,
              prompt,
              negative_prompt: negative || undefined,
              variant_id: variantId || undefined,
              idempotency_key: `${itemId}-${Date.now()}`,
            });
            setJob(created.job.status);
            const latest = await getAssetJob(token, created.job.id, clientId);
            setJob(`${latest.job.status}${latest.job.error_code ? ` · ${assetErrorText(latest.job.error_code)}` : ''}`);
            await load();
            onChanged();
          } catch (caught) {
            note(caught, 'Không tạo được job.');
          }
        }}
      >
        Yêu cầu sinh asset
      </Button>
      {job ? <p>Job: {job}</p> : null}
      <Select id={`origin-${itemId}`} value={origin} onChange={(event) => setOrigin(event.target.value as 'real' | 'designer')}>
        <option value="real">Ảnh thật</option>
        <option value="designer">Designer</option>
      </Select>
      <label><input type="checkbox" checked={hasPerson} onChange={(event) => setHasPerson(event.target.checked)} /> Có người thật</label>
      <label><input type="checkbox" checked={realEstate} onChange={(event) => setRealEstate(event.target.checked)} /> Dự án bất động sản</label>
      <label><input type="checkbox" checked={designer3d} onChange={(event) => setDesigner3d(event.target.checked)} /> Phối cảnh 3D</label>
      <Input id={`talent-${itemId}`} value={talent} onChange={(event) => setTalent(event.target.value)} />
      <Button
        onClick={async () => {
          const token = getAccessToken();
          if (!token) return;
          if (hasPerson && !talent.trim()) {
            setMessage('Ảnh có người thật cần xác nhận quyền hình ảnh.');
            return;
          }
          const input = document.getElementById(`file-${itemId}`) as HTMLInputElement | null;
          const file = input?.files?.[0];
          if (!file) return;
          const buffer = await file.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          let binary = '';
          bytes.forEach((value) => {
            binary += String.fromCharCode(value);
          });
          try {
            await importAsset(token, {
              client_id: clientId,
              item_id: itemId,
              variant_id: variantId || undefined,
              file_b64: btoa(binary),
              ...importPayload({
                origin,
                hasRealPerson: hasPerson,
                realEstate,
                designer3d,
                talentRelease: talent,
              }),
            });
            await load();
            onChanged();
          } catch (caught) {
            note(caught, 'Không nhập được ảnh.');
          }
        }}
      >
        Nhập ảnh
      </Button>
      <input id={`file-${itemId}`} type="file" accept="image/jpeg,image/png,image/webp,video/mp4" />
      <Select id={`anchor-${itemId}`} value={anchor} onChange={(event) => setAnchor(event.target.value)}>
        <option value="center">Giữa</option>
        <option value="top">Trên</option>
        <option value="bottom">Dưới</option>
        <option value="left">Trái</option>
        <option value="right">Phải</option>
      </Select>
      <Button onClick={() => load()}>Tải danh sách asset</Button>
      {message ? <p>{message}</p> : null}
      {rows.map((row) => {
        const current = answers[row.id] ?? {};
        return (
          <div key={row.id}>
            <p>
              {row.origin} · {row.aspect_ratio ?? 'chưa có tỷ lệ'} · {row.selected ? 'đã chọn' : 'ứng viên'}
            </p>
            <p>{placementWarning(channel, row.aspect_ratio)}</p>
            <p>Provenance: {row.provenance?.adapter ?? '—'} {row.provenance?.model_or_workflow ?? ''}</p>
            {preview[row.id] ? <img alt="Ứng viên asset" src={preview[row.id]} /> : null}
            <Button
              onClick={async () => {
                const token = getAccessToken();
                if (!token) return;
                try {
                  const shown = await previewAsset(token, row.id, clientId);
                  setPreview((prev) => ({ ...prev, [row.id]: `data:${shown.preview.mime};base64,${shown.preview.file_b64}` }));
                } catch (caught) {
                  note(caught, 'Không xem được asset.');
                }
              }}
            >
              Xem trước
            </Button>
            {(['1:1', '4:5', '9:16'] as const).map((ratio) => (
              <Button
                key={ratio}
                onClick={async () => {
                  const token = getAccessToken();
                  if (!token) return;
                  try {
                    await cropAsset(token, row.id, {
                      client_id: clientId,
                      aspect_ratio: ratio,
                      anchor,
                      channel: channel === 'ig' ? 'ig' : 'fb',
                    });
                    await load();
                    onChanged();
                  } catch (caught) {
                    note(caught, 'Không cắt được ảnh.');
                  }
                }}
              >
                Cắt {ratio}
              </Button>
            ))}
            <Button
              onClick={async () => {
                const token = getAccessToken();
                if (!token) return;
                try {
                  await selectAsset(token, row.id, { client_id: clientId, selected: !row.selected });
                  await load();
                  onChanged();
                } catch (caught) {
                  note(caught, 'Không chọn được asset.');
                }
              }}
            >
              {row.selected ? 'Bỏ chọn' : 'Chọn cho bài'}
            </Button>
            {CHECKS.map(([key, label]) => (
              <fieldset key={key}>
                <legend>{label}</legend>
                <AssetCheckRadios
                  name={`${row.id}-${key}`}
                  value={current[key]}
                  onPick={(next) => setAnswers((prev) => ({
                    ...prev,
                    [row.id]: { ...current, [key]: next },
                  }))}
                />
              </fieldset>
            ))}
            <Select
              id={`ident-${row.id}`}
              value={current.identifiable_real_person == null ? '' : current.identifiable_real_person ? 'yes' : 'no'}
              onChange={(event) => setAnswers((prev) => ({
                ...prev,
                [row.id]: { ...current, identifiable_real_person: event.target.value === '' ? null : event.target.value === 'yes' },
              }))}
            >
              <option value="">Người nhận diện được?</option>
              <option value="yes">Có</option>
              <option value="no">Không</option>
            </Select>
            <Button
              onClick={async () => {
                const token = getAccessToken();
                if (!token) return;
                if (!checklistReady(current)) {
                  setMessage('Cần trả lời đủ từng mục checklist trước khi nộp.');
                  return;
                }
                try {
                  await reviewAsset(token, row.id, { client_id: clientId, ...current });
                  onChanged();
                } catch (caught) {
                  note(caught, 'Không nộp được checklist.');
                }
              }}
            >
              Nộp checklist
            </Button>
          </div>
        );
      })}
    </div>
  );
}
