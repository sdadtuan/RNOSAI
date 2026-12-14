import { resolveWorkerStartup } from './worker-startup';

describe('worker startup DATABASE_URL', () => {
  it('exits with an error when the worker is enabled and DATABASE_URL is missing', () => {
    const result = resolveWorkerStartup({ AUTOMATION_WORKER_ENABLED: 'true' });
    expect(result).toEqual({
      action: 'exit',
      code: 1,
      message: 'DATABASE_URL is required; refusing the app-config database fallback',
    });
    expect(JSON.stringify(result)).not.toContain('postgresql://');
  });

  it('does not boot Nest when the worker flag is off', () => {
    expect(resolveWorkerStartup({})).toMatchObject({ action: 'exit', code: 0 });
  });

  it('runs only when the flag is on and DATABASE_URL is set', () => {
    expect(
      resolveWorkerStartup({
        AUTOMATION_WORKER_ENABLED: 'true',
        DATABASE_URL: 'postgresql://example',
      }),
    ).toEqual({ action: 'run' });
  });
});
