'use client';

import { useState } from 'react';
import { Button, Input, Select } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { META_API_BASE } from '@/lib/meta/api';
import {
  assetErrorText,
  createAssetJob,
  cropAsset,
  getAssetJob,
  importAsset,
  listAssets,
  placementWarning,
  reviewAsset,
  selectAsset,
  signedAssetUrl,
  type AssetRow,
} from '@/lib/meta-agent/content-assets';
import { ConsoleApiError } from '@/lib/meta-agent/console';

export function ContentAssetPanel({
  clientId,
  itemId,
  channel,
  onChanged,
}: {
  clientId: string;
  itemId: string;
  channel: string | null;
  onChanged: () => void;
}) {
  const [hidden, setHidden] = useState(false);
  const [rows, setRows] = useState<AssetRow[]>([]);
  const [prompt, setPrompt] = useState('');
  const [kind, setKind] = useState('still_image');
  const [job, setJob] = useState('');
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState<Record<string, string>>({});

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
      setMessage(caught instanceof Error ? assetErrorText(caught.message) : 'Không tải được asset.');
    }
  }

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
      <Input id={`prompt-${itemId}`} value={prompt} onChange={(event) => setPrompt(event.target.value)} />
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
              idempotency_key: `${itemId}-${Date.now()}`,
            });
            setJob(created.job.status);
            const latest = await getAssetJob(token, created.job.id, clientId);
            setJob(`${latest.job.status}${latest.job.error_code ? ` · ${assetErrorText(latest.job.error_code)}` : ''}`);
            await load();
            onChanged();
          } catch (caught) {
            setMessage(caught instanceof Error ? assetErrorText(caught.message) : 'Không tạo được job.');
          }
        }}
      >
        Yêu cầu sinh asset
      </Button>
      {job ? <p>Job: {job}</p> : null}
      <Button
        onClick={async () => {
          const token = getAccessToken();
          if (!token) return;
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
              file_b64: btoa(binary),
              origin: 'real',
              has_real_person: false,
              real_estate_project: false,
              designer_3d: false,
            });
            await load();
            onChanged();
          } catch (caught) {
            setMessage(caught instanceof Error ? assetErrorText(caught.message) : 'Không nhập được ảnh.');
          }
        }}
      >
        Nhập ảnh thật
      </Button>
      <input id={`file-${itemId}`} type="file" accept="image/jpeg,image/png,image/webp,video/mp4" />
      <Button onClick={() => load()}>Tải danh sách asset</Button>
      {message ? <p>{message}</p> : null}
      {rows.map((row) => (
        <div key={row.id}>
          <p>
            {row.origin} · {row.aspect_ratio ?? 'chưa có tỷ lệ'} · {row.selected ? 'đã chọn' : 'ứng viên'}
          </p>
          <p>{placementWarning(channel, row.aspect_ratio)}</p>
          <p>Provenance: {row.provenance?.adapter ?? '—'} {row.provenance?.model_or_workflow ?? ''}</p>
          {preview[row.id] ? <img alt="Asset đã chọn" src={`${META_API_BASE}${preview[row.id]}`} /> : null}
          <Button
            onClick={async () => {
              const token = getAccessToken();
              if (!token) return;
              await cropAsset(token, row.id, { client_id: clientId, aspect_ratio: '1:1', channel: channel === 'ig' ? 'ig' : 'fb' });
              await cropAsset(token, row.id, { client_id: clientId, aspect_ratio: '4:5', channel: channel === 'ig' ? 'ig' : 'fb' });
              await cropAsset(token, row.id, { client_id: clientId, aspect_ratio: '9:16', channel: channel === 'ig' ? 'ig' : 'fb' });
              await load();
              onChanged();
            }}
          >
            Cắt 1:1, 4:5, 9:16
          </Button>
          <Button
            onClick={async () => {
              const token = getAccessToken();
              if (!token) return;
              await selectAsset(token, row.id, { client_id: clientId, selected: !row.selected });
              if (!row.selected) {
                const signed = await signedAssetUrl(token, row.id, clientId);
                setPreview((current) => ({ ...current, [row.id]: signed.download }));
              }
              await load();
              onChanged();
            }}
          >
            {row.selected ? 'Bỏ chọn' : 'Chọn cho bài'}
          </Button>
          <Button
            onClick={async () => {
              const token = getAccessToken();
              if (!token) return;
              await reviewAsset(token, row.id, {
                client_id: clientId,
                hands_face_ok: true,
                text_ok: true,
                logo_ok: true,
                figures_ok: true,
                identifiable_real_person: false,
              });
              onChanged();
            }}
          >
            Nộp checklist đạt
          </Button>
        </div>
      ))}
    </div>
  );
}
