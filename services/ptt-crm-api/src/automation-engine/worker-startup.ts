export type WorkerStartup =
  | { action: 'exit'; code: 0 | 1; message: string }
  | { action: 'run' };

const ENABLED = new Set(['1', 'true', 'yes']);

/** Same switch the worker process uses. Absent or any other value means disabled. */
export function isAutomationWorkerEnabled(env: Record<string, string | undefined>): boolean {
  return ENABLED.has(String(env.AUTOMATION_WORKER_ENABLED ?? '').trim().toLowerCase());
}

/**
 * Decide before Nest boots. A missing DATABASE_URL must not fall through to the
 * hardcoded URL in app-config.service.ts. The disabled worker exits 0 and never
 * constructs that service.
 */
export function resolveWorkerStartup(env: Record<string, string | undefined>): WorkerStartup {
  const enabled = isAutomationWorkerEnabled(env);
  if (!enabled) {
    return {
      action: 'exit',
      code: 0,
      message: 'AUTOMATION_WORKER_ENABLED is false; worker exits without consuming jobs',
    };
  }
  if (!String(env.DATABASE_URL ?? '').trim()) {
    return {
      action: 'exit',
      code: 1,
      message: 'DATABASE_URL is required; refusing the app-config database fallback',
    };
  }
  return { action: 'run' };
}
