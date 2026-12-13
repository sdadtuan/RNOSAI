'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { AdminPageShell } from '@/components/admin';
import { fetchAutomationExecution } from '@/lib/automation-api';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { hasCap, type StoredStaffUser } from '@/lib/auth';

export default function AutomationExecutionPage() {
  const params = useParams<{ id: string }>();
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => hasCap(staff, 'automation_workflows', 'view'));
  const [execution, setExecution] = useState<Record<string, unknown> | null>(null);
  const [steps, setSteps] = useState<Array<Record<string, unknown>>>([]);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!token || !params.id) return;
    void fetchAutomationExecution(token, params.id)
      .then((out) => {
        setExecution(out.data.execution);
        setSteps(out.data.steps);
      })
      .catch((err: unknown) => setMessage(err instanceof Error ? err.message : 'Không tải được'));
  }, [token, params.id]);

  return (
    <AdminPageShell user={user as StoredStaffUser | null} onLogout={logout} section="ai-automation" title="Lần chạy" subtitle={params.id}>
      {loading ? <p>Đang tải…</p> : null}
      {error ? <p>{error}</p> : null}
      {message ? <p>{message}</p> : null}
      {execution ? (
        <p>
          Trạng thái {String(execution.status)} · khách {String(execution.customer_id ?? '—')} · dự án {String(execution.project_id ?? '—')}
          {execution.error_message ? ` · ${String(execution.error_message)}` : ''}
        </p>
      ) : null}
      <ol>
        {steps.map((step) => (
          <li key={String(step.id)}>
            <strong>{String(step.node_type)}</strong> {String(step.node_key)} · {String(step.status)}
            {step.error_message ? ` · ${String(step.error_message)}` : ''}
            {step.cost_usd != null ? ` · $${String(step.cost_usd)}` : ''}
            <div className="muted">{step.started_at ? new Date(String(step.started_at)).toLocaleString('vi-VN') : ''}</div>
          </li>
        ))}
      </ol>
    </AdminPageShell>
  );
}
