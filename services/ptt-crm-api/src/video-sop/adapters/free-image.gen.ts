import type { IImageGen, VdImageGenInput, VdImageGenResult } from './i-image-gen';

/**
 * 100% free, no-key image generation fallback used only when neither Leonardo nor Replicate is configured.
 * Order: Pollinations.ai (flux) -> AI Horde anonymous. Never returns stub/HTML content: every result is
 * validated by magic bytes and minimum size before it is accepted.
 */

export type DetectedImage = { mime: 'image/png' | 'image/jpeg' | 'image/webp'; ext: 'png' | 'jpg' | 'webp' };

export const FREE_IMAGE_MIN_BYTES = 5 * 1024;

export function detectImageType(buf: Buffer | null | undefined): DetectedImage | null {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

export function isFreeImageFallbackEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = String(env.PTT_FREE_IMAGE_FALLBACK ?? '').trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no');
}

type FetchLike = typeof fetch;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function validImage(buf: Buffer): boolean {
  return buf.length >= FREE_IMAGE_MIN_BYTES && detectImageType(buf) !== null;
}

function errText(err: unknown): string {
  return (err as Error)?.message ?? String(err);
}

export class FreeImageGen implements IImageGen {
  readonly providerName = 'free' as const;

  constructor(
    private readonly opts: {
      fetchFn?: FetchLike;
      pollinationsAttempts?: number;
      pollinationsTimeoutMs?: number;
      hordeTimeoutMs?: number;
      sleepFn?: (ms: number) => Promise<void>;
    } = {},
  ) {}

  private get fetchFn(): FetchLike {
    return this.opts.fetchFn ?? fetch;
  }

  async generate(input: VdImageGenInput): Promise<VdImageGenResult> {
    const errors: string[] = [];
    try {
      return await this.pollinations(input);
    } catch (err) {
      errors.push('Pollinations: ' + errText(err));
    }
    try {
      return await this.horde(input);
    } catch (err) {
      errors.push('AI Horde: ' + errText(err));
    }
    throw new Error('Không tạo được ảnh bằng dịch vụ miễn phí (' + errors.join(' | ') + ')');
  }

  private async pollinations(input: VdImageGenInput): Promise<VdImageGenResult> {
    const attempts = Math.max(1, this.opts.pollinationsAttempts ?? 4);
    const timeoutMs = this.opts.pollinationsTimeoutMs ?? 60_000;
    const wait = this.opts.sleepFn ?? sleep;
    const seed = Number.isFinite(input.seed) ? Number(input.seed) : Math.floor(Math.random() * 1_000_000);
    const width = Math.max(256, Math.min(1280, Math.round(input.width || 1024)));
    const height = Math.max(256, Math.min(1280, Math.round(input.height || 1024)));
    const url =
      'https://image.pollinations.ai/prompt/' +
      encodeURIComponent(String(input.prompt ?? '').slice(0, 900)) +
      '?width=' + width + '&height=' + height + '&nologo=true&model=flux&seed=' + seed;
    let last = '';
    for (let i = 0; i < attempts; i += 1) {
      let status = 0;
      try {
        const res = await this.fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
        status = res.status;
        const buf = Buffer.from(await res.arrayBuffer());
        if (res.ok && validImage(buf)) {
          return { buffer: buf, provider: 'pollinations', providerId: 'pollinations-flux-' + seed, seed };
        }
        if (res.ok) {
          last = 'phản hồi không phải ảnh hợp lệ (' + buf.length + ' bytes)';
        } else {
          last = 'HTTP ' + res.status + ' ' + buf.toString('utf8').slice(0, 160).replace(/\s+/g, ' ');
        }
      } catch (err) {
        last = errText(err);
      }
      if (i < attempts - 1) {
        // Free tier: 1 image / 45s per network -> wait out the window on 402, otherwise short backoff.
        await wait(status === 402 ? 47_000 : 5_000);
      }
    }
    throw new Error(last || 'không có phản hồi');
  }

  private async horde(input: VdImageGenInput): Promise<VdImageGenResult> {
    const deadline = Date.now() + (this.opts.hordeTimeoutMs ?? 60_000);
    const wait = this.opts.sleepFn ?? sleep;
    const headers = { 'Content-Type': 'application/json', apikey: '0000000000', 'Client-Agent': 'ptt-crm:1.0:local' };
    const submit = await this.fetchFn('https://aihorde.net/api/v2/generate/async', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: String(input.prompt ?? '').slice(0, 900),
        params: { width: 512, height: 512, steps: 20, n: 1 },
        r2: true,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const sub = (await submit.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!submit.ok || !sub.id) throw new Error('submit HTTP ' + submit.status + (sub.message ? ' ' + sub.message : ''));
    while (Date.now() < deadline) {
      await wait(3_000);
      const check = (await (
        await this.fetchFn('https://aihorde.net/api/v2/generate/check/' + sub.id, { signal: AbortSignal.timeout(10_000) })
      ).json()) as { done?: boolean; faulted?: boolean; is_possible?: boolean; queue_position?: number };
      if (check.faulted) throw new Error('job faulted');
      if (check.is_possible === false) throw new Error('không có worker khả dụng');
      if (!check.done) continue;
      const st = (await (
        await this.fetchFn('https://aihorde.net/api/v2/generate/status/' + sub.id, { signal: AbortSignal.timeout(10_000) })
      ).json()) as { generations?: Array<{ img?: string; censored?: boolean }> };
      const g = st.generations?.[0];
      if (!g?.img) throw new Error('không có ảnh trả về');
      if (g.censored) throw new Error('ảnh bị kiểm duyệt');
      const buf = /^https?:/i.test(g.img)
        ? Buffer.from(await (await this.fetchFn(g.img, { signal: AbortSignal.timeout(20_000) })).arrayBuffer())
        : Buffer.from(g.img, 'base64');
      if (!validImage(buf)) throw new Error('ảnh trả về không hợp lệ (' + buf.length + ' bytes)');
      return { buffer: buf, provider: 'aihorde', providerId: sub.id, seed: Number(input.seed ?? 0) || 0 };
    }
    throw new Error('hết thời gian chờ hàng đợi');
  }
}
