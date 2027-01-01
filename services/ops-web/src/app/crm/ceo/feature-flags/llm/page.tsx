'use client';

import { useEffect, useState } from 'react';
import { StaffPageShell } from '@/components/layout';
import { useStaffAuth } from '@/components/crm/ai-orchestrator/useCeoAuth';
import { getAccessToken } from '@/lib/auth';
import { API_BASE } from '@/lib/api';

type ModelRow = { provider: string; model: string };
type Selection = {
  scope: string;
  task_name: string | null;
  provider: string;
  model: string;
  fallback_enabled: boolean;
  fallback_providers: string[];
};

const TASK_LABEL: Record<string, string> = {
  content_caption: 'Caption',
  content_reels: 'Reels',
  content_variants: 'Biến thể',
};

export default function LlmProvidersPage() {
  const { user, logout } = useStaffAuth('/crm/ceo/feature-flags');
  const [models, setModels] = useState<ModelRow[]>([]);
  const [selections, setSelections] = useState<Selection[]>([]);
  const [keys, setKeys] = useState<Record<string, boolean>>({});
  const [canWrite, setCanWrite] = useState(false);
  const [tasks, setTasks] = useState<string[]>([]);
  const [task, setTask] = useState('content_caption');
  const [provider, setProvider] = useState('anthropic');
  const [model, setModel] = useState('');
  const [fallback, setFallback] = useState(false);
  const [fallbackProviders, setFallbackProviders] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');

  async function load() {
    const token = getAccessToken();
    if (!token) return;
    const res = await fetch(`${API_BASE}/api/v1/feature-flags/llm-providers`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
    const body = await res.json();
    if (!res.ok) {
      setError(String(body.error ?? 'Không tải được nhà cung cấp'));
      return;
    }
    setModels(body.models ?? []);
    setSelections(body.selections ?? []);
    setKeys(body.keys ?? {});
    setCanWrite(Boolean(body.can_write));
    setTasks(body.tasks ?? []);
  }

  useEffect(() => {
    void load();
  }, [user]);

  const choices = models.filter((row) => row.provider === provider);

  return (
    <StaffPageShell
      user={user}
      onLogout={logout}
      breadcrumb={[
        { label: 'CEO', href: '/crm/ceo' },
        { label: 'Quản lý cờ tính năng', href: '/crm/ceo/feature-flags' },
        { label: 'Nhà cung cấp LLM' },
      ]}
    >
      <p>
        <a href="/crm/ceo/feature-flags">Về trang cờ</a>
      </p>
      {error ? <p>{error}</p> : null}
      <p>
        Khoá API:{' '}
        {['anthropic', 'openai', 'gemini', 'xai'].map((name) => (
          <span key={name}>
            {name}: {keys[name] ? 'có' : 'chưa'}{' '}
          </span>
        ))}
      </p>
      <ul>
        {selections.map((row) => (
          <li key={`${row.scope}:${row.task_name ?? 'tenant'}`}>
            {row.task_name ?? 'tenant'}: {row.provider} / {row.model}
            {row.fallback_enabled ? ' (dự phòng bật)' : ''}
          </li>
        ))}
      </ul>
      {canWrite ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const token = getAccessToken();
            if (!token) return;
            void fetch(`${API_BASE}/api/v1/feature-flags/llm-providers`, {
              method: 'PUT',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                task_name: task,
                provider,
                model,
                fallback_enabled: fallback,
                fallback_providers: fallbackProviders.filter((name) => name !== provider),
                reason,
                typed_confirmation: typed,
              }),
            }).then(async (res) => {
              const body = await res.json().catch(() => ({}));
              if (!res.ok) {
                setError(String(body.error ?? 'Không lưu được'));
                return;
              }
              setError('');
              await load();
            });
          }}
        >
          <label>
            Tác vụ
            <select value={task} onChange={(event) => setTask(event.target.value)}>
              {tasks.map((name) => (
                <option key={name} value={name}>
                  {TASK_LABEL[name] ?? name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Nhà cung cấp
            <select
              value={provider}
              onChange={(event) => {
                setProvider(event.target.value);
                setModel('');
              }}
            >
              {['anthropic', 'openai', 'gemini', 'xai'].map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Model
            <select value={model} onChange={(event) => setModel(event.target.value)}>
              <option value="">Chọn model có giá</option>
              {choices.map((row) => (
                <option key={row.model} value={row.model}>
                  {row.model}
                </option>
              ))}
            </select>
          </label>
          <label>
            <input type="checkbox" checked={fallback} onChange={(event) => setFallback(event.target.checked)} />
            Bật dự phòng
          </label>
          {['anthropic', 'openai', 'gemini', 'xai']
            .filter((name) => name !== provider)
            .map((name) => (
              <label key={name}>
                <input
                  type="checkbox"
                  checked={fallbackProviders.includes(name)}
                  onChange={(event) => {
                    setFallbackProviders((current) =>
                      event.target.checked ? [...current, name] : current.filter((item) => item !== name),
                    );
                  }}
                />
                Dự phòng {name}
              </label>
            ))}
          <label>
            Lý do
            <input value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
          <label>
            Gõ lại tên tác vụ
            <input value={typed} onChange={(event) => setTyped(event.target.value)} />
          </label>
          <button type="submit">Lưu</button>
        </form>
      ) : null}
    </StaffPageShell>
  );
}
