import type { Pool, PoolClient } from 'pg';
import { resolveWorkloadTaskThresholds } from './staff-workload.util';

type Db = Pool | PoolClient;

export type CrmImplConfigRow = {
  standard_monthly_hours: number;
  workload_free_max_pct: number;
  workload_medium_max_pct: number;
  workload_busy_max_pct: number;
  workload_free_max_tasks: number;
  workload_medium_max_tasks: number;
  workload_busy_max_tasks: number;
  updated_at: string | null;
  updated_by: string | null;
};

export async function ensureCrmImplConfigTable(db: Db): Promise<void> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS crm_impl_config (
      id INT PRIMARY KEY DEFAULT 1,
      standard_monthly_hours NUMERIC(8, 2) NOT NULL DEFAULT 198,
      workload_free_max_pct NUMERIC(6, 2) NOT NULL DEFAULT 50,
      workload_medium_max_pct NUMERIC(6, 2) NOT NULL DEFAULT 80,
      workload_busy_max_pct NUMERIC(6, 2) NOT NULL DEFAULT 100,
      workload_free_max_tasks INTEGER NOT NULL DEFAULT 2,
      workload_medium_max_tasks INTEGER NOT NULL DEFAULT 4,
      workload_busy_max_tasks INTEGER NOT NULL DEFAULT 6,
      updated_at TIMESTAMPTZ,
      updated_by TEXT,
      CONSTRAINT crm_impl_config_singleton CHECK (id = 1)
    )`,
  );
  await db.query(`ALTER TABLE crm_impl_config ADD COLUMN IF NOT EXISTS workload_free_max_pct NUMERIC(6, 2) NOT NULL DEFAULT 50`);
  await db.query(`ALTER TABLE crm_impl_config ADD COLUMN IF NOT EXISTS workload_medium_max_pct NUMERIC(6, 2) NOT NULL DEFAULT 80`);
  await db.query(`ALTER TABLE crm_impl_config ADD COLUMN IF NOT EXISTS workload_busy_max_pct NUMERIC(6, 2) NOT NULL DEFAULT 100`);
  await db.query(`ALTER TABLE crm_impl_config ADD COLUMN IF NOT EXISTS workload_free_max_tasks INTEGER NOT NULL DEFAULT 2`);
  await db.query(`ALTER TABLE crm_impl_config ADD COLUMN IF NOT EXISTS workload_medium_max_tasks INTEGER NOT NULL DEFAULT 4`);
  await db.query(`ALTER TABLE crm_impl_config ADD COLUMN IF NOT EXISTS workload_busy_max_tasks INTEGER NOT NULL DEFAULT 6`);
  await db.query(
    `INSERT INTO crm_impl_config (id, standard_monthly_hours, updated_at)
     VALUES (1, 198, NOW()) ON CONFLICT (id) DO NOTHING`,
  );
}

export async function readImplConfig(db: Db): Promise<CrmImplConfigRow> {
  await ensureCrmImplConfigTable(db);
  const result = await db.query(
    `SELECT standard_monthly_hours::float8 AS standard_monthly_hours,
            workload_free_max_pct::float8 AS workload_free_max_pct,
            workload_medium_max_pct::float8 AS workload_medium_max_pct,
            workload_busy_max_pct::float8 AS workload_busy_max_pct,
            workload_free_max_tasks::int AS workload_free_max_tasks,
            workload_medium_max_tasks::int AS workload_medium_max_tasks,
            workload_busy_max_tasks::int AS workload_busy_max_tasks,
            updated_at, updated_by
     FROM crm_impl_config WHERE id = 1`,
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return {
    standard_monthly_hours: Number(row?.standard_monthly_hours ?? 198),
    workload_free_max_pct: Number(row?.workload_free_max_pct ?? 50),
    workload_medium_max_pct: Number(row?.workload_medium_max_pct ?? 80),
    workload_busy_max_pct: Number(row?.workload_busy_max_pct ?? 100),
    workload_free_max_tasks: Number(row?.workload_free_max_tasks ?? 2),
    workload_medium_max_tasks: Number(row?.workload_medium_max_tasks ?? 4),
    workload_busy_max_tasks: Number(row?.workload_busy_max_tasks ?? 6),
    updated_at: row?.updated_at != null ? String(row.updated_at) : null,
    updated_by: row?.updated_by != null ? String(row.updated_by) : null,
  };
}

export type PatchImplConfigInput = {
  standard_monthly_hours?: number;
  workload_free_max_pct?: number;
  workload_medium_max_pct?: number;
  workload_busy_max_pct?: number;
  workload_free_max_tasks?: number;
  workload_medium_max_tasks?: number;
  workload_busy_max_tasks?: number;
};

export async function writeImplConfig(
  db: Db,
  patch: PatchImplConfigInput,
  updatedBy: string,
): Promise<CrmImplConfigRow> {
  await ensureCrmImplConfigTable(db);
  const current = await readImplConfig(db);
  const hours = Math.max(
    1,
    Math.min(400, Number(patch.standard_monthly_hours ?? current.standard_monthly_hours)),
  );
  const freeMax = Math.max(0, Math.min(200, Number(patch.workload_free_max_pct ?? current.workload_free_max_pct)));
  const mediumMax = Math.max(
    freeMax,
    Math.min(200, Number(patch.workload_medium_max_pct ?? current.workload_medium_max_pct)),
  );
  const busyMax = Math.max(
    mediumMax,
    Math.min(300, Number(patch.workload_busy_max_pct ?? current.workload_busy_max_pct)),
  );
  const tasks = resolveWorkloadTaskThresholds(
    {
      free_max_tasks: patch.workload_free_max_tasks,
      medium_max_tasks: patch.workload_medium_max_tasks,
      busy_max_tasks: patch.workload_busy_max_tasks,
    },
    {
      free_max_tasks: current.workload_free_max_tasks,
      medium_max_tasks: current.workload_medium_max_tasks,
      busy_max_tasks: current.workload_busy_max_tasks,
    },
  );
  await db.query(
    `UPDATE crm_impl_config
        SET standard_monthly_hours = $1,
            workload_free_max_pct = $2,
            workload_medium_max_pct = $3,
            workload_busy_max_pct = $4,
            workload_free_max_tasks = $5,
            workload_medium_max_tasks = $6,
            workload_busy_max_tasks = $7,
            updated_at = NOW(),
            updated_by = $8
      WHERE id = 1`,
    [
      hours,
      freeMax,
      mediumMax,
      busyMax,
      tasks.free_max_tasks,
      tasks.medium_max_tasks,
      tasks.busy_max_tasks,
      updatedBy.slice(0, 120),
    ],
  );
  return readImplConfig(db);
}