import { Pool } from 'pg';
import { EXPAND_BRIEF_CODES_TO_SERVICES_SQL } from '../p13/catalog/library-brief-options';
import { parseSalesKitPdf } from '../intake/sales-kit-ingest.util';
import {
  budgetLabel,
  readDiscoveryBriefFromAnswers,
  timelineLabel,
  type SalesDiscoveryBrief,
} from '../intake/sales-discovery.util';

export type SolutionAiServiceLine = {
  slug: string;
  name: string;
  scopes: Array<{ id: number; name: string }>;
};

export type SolutionAiAttachmentText = {
  name: string;
  text: string;
  error?: string;
};

export type SolutionAiContext = {
  companyName: string;
  discovery: SalesDiscoveryBrief | null;
  discoveryText: string;
  serviceLines: SolutionAiServiceLine[];
  serviceLinesText: string;
  budgetLabel: string;
  timelineLabel: string;
  callNotes: string;
  attachments: SolutionAiAttachmentText[];
  attachmentText: string;
};

export async function loadSolutionAiContext(
  databaseUrl: string,
  leadId: number,
  plan?: { id?: number; strategy_framework?: unknown; strategy_framework_json?: unknown },
): Promise<SolutionAiContext> {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
    idleTimeoutMillis: 1_000,
    connectionTimeoutMillis: 4_000,
  });
  try {
    const session = await loadLatestSession(pool, leadId);
    const discovery = readDiscoveryBriefFromAnswers(session?.answers_json) ?? null;
    const services = Array.isArray(discovery?.services) ? discovery.services : [];
    const serviceLines = await resolveServiceLines(pool, services);
    const attachments = await extractSolutionAttachmentText(planFiles(plan));
    const companyName = String(discovery?.company_name || session?.company_name || '').trim();
    const budget = budgetLabel(String(discovery?.budget_band ?? ''));
    const timeline = timelineLabel(String(discovery?.timeline_band ?? ''));
    const callNotes = String(discovery?.call_notes ?? '').trim();
    return {
      companyName,
      discovery,
      discoveryText: formatDiscovery(discovery, session),
      serviceLines,
      serviceLinesText: formatServiceLines(serviceLines, services),
      budgetLabel: budget || String(discovery?.budget_band ?? ''),
      timelineLabel: timeline || String(discovery?.timeline_band ?? ''),
      callNotes,
      attachments,
      attachmentText: formatAttachments(attachments),
    };
  } finally {
    await pool.end().catch(() => undefined);
  }
}

export async function extractSolutionAttachmentText(
  files: Array<{ name?: string; data_url?: string; mime?: string }>,
  maxChars = 12_000,
): Promise<SolutionAiAttachmentText[]> {
  const out: SolutionAiAttachmentText[] = [];
  for (const file of files) {
    const name = String(file.name ?? 'file').trim() || 'file';
    const dataUrl = String(file.data_url ?? '');
    const mime = String(file.mime ?? '');
    const isPdf =
      /pdf/i.test(mime) || /\.pdf$/i.test(name) || /^data:application\/pdf/i.test(dataUrl);
    if (!isPdf) {
      out.push({ name, text: '', error: 'not_pdf' });
      continue;
    }
    const buf = dataUrlToBuffer(dataUrl);
    if (!buf) {
      out.push({ name, text: '', error: 'unreadable' });
      continue;
    }
    const parsed = await parseSalesKitPdf(buf);
    const text = (parsed.chunks ?? [])
      .map((chunk) => [chunk.title, chunk.body].filter(Boolean).join('\n'))
      .join('\n')
      .trim()
      .slice(0, maxChars);
    out.push({
      name,
      text,
      error: parsed.error || (!text ? 'empty' : undefined),
    });
  }
  return out;
}

async function loadLatestSession(
  pool: Pool,
  leadId: number,
): Promise<{ answers_json: unknown; company_name?: string; contact_name?: string; decision?: string; bant_total?: unknown } | null> {
  const result = await pool.query(
    `SELECT answers_json, company_name, contact_name, decision, bant_total
       FROM crm_lead_intake_sessions
      WHERE lead_id = $1 AND status = 'completed'
      ORDER BY completed_at DESC NULLS LAST, id DESC
      LIMIT 1`,
    [leadId],
  );
  return (result.rows[0] as typeof result.rows[0] | undefined) ?? null;
}

async function resolveServiceLines(pool: Pool, services: string[]): Promise<SolutionAiServiceLine[]> {
  const raw = [...new Set(services.map((value) => String(value ?? '').trim()).filter(Boolean))];
  if (!raw.length) return [];
  const expanded = await pool.query<{ service_code: string }>(EXPAND_BRIEF_CODES_TO_SERVICES_SQL, [raw]);
  const parentCodes = [
    ...new Set(
      expanded.rows
        .map((row) => String(row.service_code ?? '').trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
  if (!parentCodes.length) return [];
  const groupResult = await pool.query(
    `SELECT upper(trim(g.code)) AS code, g.name
       FROM crm_service_groups g
      WHERE g.is_active AND upper(trim(g.code)) = ANY($1::text[])`,
    [parentCodes],
  );
  const names = new Map<string, string>();
  for (const row of groupResult.rows as Array<{ code: string; name: string }>) {
    names.set(String(row.code), String(row.name ?? row.code));
  }
  const picksByParent = new Map<string, Array<{ id: number; name: string }>>();
  let pickId = 0;
  const itemPicks: number[] = [];
  const phasePicks: Array<{ parent: string; phaseCode: string }> = [];
  for (const code of raw) {
    if (/^scope:\d+$/i.test(code)) continue;
    const itemMatch = /^item:(\d+)$/i.exec(code);
    if (itemMatch) {
      const itemId = Number(itemMatch[1]);
      if (Number.isFinite(itemId) && itemId > 0) itemPicks.push(Math.trunc(itemId));
      continue;
    }
    const phaseMatch = /^phase:([^:]+):([^:]+)$/i.exec(code);
    if (!phaseMatch) continue;
    phasePicks.push({ parent: phaseMatch[1].trim().toUpperCase(), phaseCode: phaseMatch[2].trim() });
  }
  if (itemPicks.length) {
    const byId = await pool.query(
      `SELECT upper(trim(g.code)) AS group_code, i.code, i.task
         FROM crm_service_items i
         JOIN crm_services s ON s.id = i.service_id AND s.is_active
         JOIN crm_service_groups g ON g.id = s.group_id AND g.is_active
        WHERE i.is_active AND i.id = ANY($1::bigint[])`,
      [itemPicks],
    );
    for (const row of byId.rows as Array<{ group_code: string; code: string; task: string }>) {
      const parent = String(row.group_code ?? '').trim().toUpperCase();
      if (!parent) continue;
      const label = `${String(row.code ?? '').trim()} — ${String(row.task ?? '').trim()}`.replace(/ — $/, '');
      const list = picksByParent.get(parent) ?? [];
      list.push({ id: ++pickId, name: label || row.code });
      picksByParent.set(parent, list);
    }
  }
  for (const pick of phasePicks) {
    const taskResult = await pool.query(
      `SELECT i.code, i.task
         FROM crm_service_groups g
         JOIN crm_services s ON s.group_id = g.id AND s.is_active
         JOIN crm_service_items i ON i.service_id = s.id AND i.is_active
        WHERE upper(trim(g.code)) = $1 AND i.phase_code = $2
        ORDER BY i.sort_order, i.code`,
      [pick.parent, pick.phaseCode],
    );
    const list = picksByParent.get(pick.parent) ?? [];
    if (taskResult.rows.length) {
      for (const row of taskResult.rows as Array<{ code: string; task: string }>) {
        const label = `${String(row.code ?? '').trim()} — ${String(row.task ?? '').trim()}`.replace(/ — $/, '');
        list.push({ id: ++pickId, name: label || row.code });
      }
    } else {
      const phaseResult = await pool.query(`SELECT ph.name FROM crm_service_phases ph WHERE ph.code = $1 LIMIT 1`, [
        pick.phaseCode,
      ]);
      const phaseName = String(phaseResult.rows[0]?.name ?? pick.phaseCode).trim() || pick.phaseCode;
      list.push({ id: ++pickId, name: phaseName });
    }
    picksByParent.set(pick.parent, list);
  }
  const taskResult = await pool.query(
    `SELECT upper(trim(g.code)) AS group_code,
            i.code AS task_code,
            i.task
       FROM crm_service_groups g
       JOIN crm_services s ON s.group_id = g.id AND s.is_active
       JOIN crm_service_items i ON i.service_id = s.id AND i.is_active AND i.quote_role_id IS NOT NULL
      WHERE g.is_active AND upper(trim(g.code)) = ANY($1::text[])
      ORDER BY g.sort_order, s.sort_order, i.sort_order, i.code`,
    [parentCodes],
  );
  const tasksByCode = new Map<string, Array<{ id: number; name: string }>>();
  for (const row of taskResult.rows as Array<{ group_code: string; task_code: string; task: string }>) {
    const key = String(row.group_code);
    const list = tasksByCode.get(key) ?? [];
    list.push({ id: list.length + 1, name: String(row.task ?? row.task_code).trim() || row.task_code });
    tasksByCode.set(key, list);
  }
  return parentCodes.map((code) => {
    const picked = picksByParent.get(code) ?? [];
    const catalog = tasksByCode.get(code) ?? [];
    return {
      slug: code,
      name: names.get(code) || code,
      scopes: picked.length ? picked : catalog,
    };
  });
}

function planFiles(
  plan?: { strategy_framework?: unknown; strategy_framework_json?: unknown },
): Array<{ name?: string; data_url?: string; mime?: string }> {
  const raw = plan?.strategy_framework ?? plan?.strategy_framework_json;
  const rec =
    typeof raw === 'string'
      ? (safeJson(raw) as Record<string, unknown> | null)
      : raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null;
  if (!rec) return [];
  const files = rec.mkt_files;
  const list = typeof files === 'string' ? safeJson(files) : files;
  return Array.isArray(list) ? (list as Array<{ name?: string; data_url?: string; mime?: string }>) : [];
}

function formatDiscovery(
  brief: SalesDiscoveryBrief | null,
  session: { contact_name?: string; decision?: string; bant_total?: unknown } | null,
): string {
  if (!brief) return session ? `Liên hệ: ${session.contact_name ?? ''}`.trim() : '';
  const lines = [
    `Công ty: ${brief.company_name || ''}`,
    `Ngành: ${brief.industry || ''}`,
    `Sản phẩm chủ lực: ${brief.flagship_product || ''}`,
    `Liên hệ: ${brief.contact_name || session?.contact_name || ''}`,
    `Vấn đề: ${brief.biggest_problem || ''}`,
    `Mục tiêu MKT: ${brief.marketing_goal || ''}`,
    `KH mục tiêu: ${brief.target_customers || ''}`,
    `Khu vực: ${brief.region || ''}`,
    `Kênh: ${(brief.channels ?? []).join(', ')}`,
    `Kết quả hiện tại: ${brief.current_results || ''}`,
    `Khó khăn: ${brief.difficulties || ''}`,
    session?.decision ? `Quyết định: ${session.decision}` : '',
    session?.bant_total != null ? `BANT: ${session.bant_total}` : '',
  ];
  return lines.filter((line) => line && !line.endsWith(': ')).join('\n');
}

function formatServiceLines(lines: SolutionAiServiceLine[], raw: string[]): string {
  if (!lines.length) return raw.join(', ');
  return lines
    .map((line) => {
      const scopes = line.scopes.map((scope) => scope.name).join('; ');
      return scopes ? `${line.name} — ${scopes}` : line.name;
    })
    .join('\n');
}

function formatAttachments(rows: SolutionAiAttachmentText[]): string {
  if (!rows.length) return '';
  return rows
    .map((row) => {
      if (row.text) return `### ${row.name}\n${row.text}`;
      return `### ${row.name}\n(không trích được text${row.error ? `: ${row.error}` : ''})`;
    })
    .join('\n\n');
}

function dataUrlToBuffer(dataUrl: string): Buffer | null {
  const match = /^data:[^;]+;base64,([a-zA-Z0-9+/=\s]+)$/.exec(String(dataUrl ?? '').trim());
  if (!match) return null;
  try {
    return Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
  } catch {
    return null;
  }
}

function safeJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
