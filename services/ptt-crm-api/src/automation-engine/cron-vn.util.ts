export const AUTOMATION_TIME_ZONE = 'Asia/Ho_Chi_Minh';

const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export interface VnClock {
  minute: number;
  hour: number;
  day: number;
  month: number;
  dow: number;
}

export function vnClock(date: Date): VnClock {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: AUTOMATION_TIME_ZONE,
    hourCycle: 'h23',
    weekday: 'short',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    minute: Number(parts.minute),
    hour: Number(parts.hour),
    day: Number(parts.day),
    month: Number(parts.month),
    dow: DOW[parts.weekday ?? ''] ?? 0,
  };
}

function fieldMatches(field: string, value: number): boolean {
  return field.split(',').some((part) => {
    const piece = part.trim();
    if (!piece) return false;
    if (piece.includes('/')) {
      const [base, stepRaw] = piece.split('/');
      const step = Number(stepRaw);
      if (!Number.isFinite(step) || step <= 0) return false;
      const start = !base || base === '*' ? 0 : Number(base);
      return value >= start && (value - start) % step === 0;
    }
    if (piece.includes('-')) {
      const [from, to] = piece.split('-').map(Number);
      return value >= from && value <= to;
    }
    if (piece === '*') return true;
    return Number(piece) === value;
  });
}

/** Five-field cron evaluated in Asia/Ho_Chi_Minh, not the host timezone. */
export function cronMatchesVn(expression: string, date: Date): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const clock = vnClock(date);
  const [minute, hour, day, month, dow] = fields;
  return (
    fieldMatches(minute, clock.minute) &&
    fieldMatches(hour, clock.hour) &&
    fieldMatches(day, clock.day) &&
    fieldMatches(month, clock.month) &&
    fieldMatches(dow, clock.dow)
  );
}

export function nextCronRunVn(expression: string, from: Date): Date {
  const startMs = Math.floor(from.getTime() / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < 8 * 24 * 60; i += 1) {
    const candidate = new Date(startMs + i * 60_000);
    if (cronMatchesVn(expression, candidate)) return candidate;
  }
  throw new Error('cron_no_match');
}
