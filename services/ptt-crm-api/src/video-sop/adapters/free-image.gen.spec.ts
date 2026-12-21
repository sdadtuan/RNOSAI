import { FreeImageGen, detectImageType, isFreeImageFallbackEnabled } from './free-image.gen';
import { selectImageGen } from './i-image-gen';

const jpeg = (size = 6000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size, 1)]);
const png = (size = 6000) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size, 2)]);
const res = (status: number, body: Buffer | string) =>
  new Response(typeof body === 'string' ? body : new Uint8Array(body), { status });

describe('free image fallback', () => {
  it('detects png/jpeg/webp magic bytes and rejects HTML/JSON', () => {
    expect(detectImageType(png())).toEqual({ mime: 'image/png', ext: 'png' });
    expect(detectImageType(jpeg())).toEqual({ mime: 'image/jpeg', ext: 'jpg' });
    expect(detectImageType(Buffer.from('<html>error</html>'))).toBeNull();
    expect(detectImageType(Buffer.from('{"status":402}'))).toBeNull();
  });

  it('keeps Leonardo > Replicate priority and uses free fallback only when no paid key', () => {
    expect(selectImageGen({ PTT_VD_LEONARDO_API_KEY: 'k', REPLICATE_API_TOKEN: 't' }).providerName).toBe('leonardo');
    expect(selectImageGen({ PTT_VD_LEONARDO_API_KEY: '', REPLICATE_API_TOKEN: 't' }).providerName).toBe('flux');
    expect(selectImageGen({ PTT_VD_LEONARDO_API_KEY: '', REPLICATE_API_TOKEN: '' }).providerName).toBe('free');
    expect(() => selectImageGen({ PTT_VD_LEONARDO_API_KEY: '', REPLICATE_API_TOKEN: '', PTT_FREE_IMAGE_FALLBACK: '0' })).toThrow('auth');
    expect(isFreeImageFallbackEnabled({})).toBe(true);
    expect(isFreeImageFallbackEnabled({ PTT_FREE_IMAGE_FALLBACK: '0' })).toBe(false);
  });

  it('retries Pollinations after the free-limit 402 and returns the real JPEG', async () => {
    const calls: string[] = [];
    const fetchFn = jest.fn(async (url: string) => {
      calls.push(String(url));
      return calls.length === 1 ? res(402, '{"status":402,"error":{"code":"FREE_LIMIT"}}') : res(200, jpeg(40000));
    }) as unknown as typeof fetch;
    const gen = new FreeImageGen({ fetchFn, sleepFn: async () => undefined });
    const out = await gen.generate({ prompt: 'logo', width: 1024, height: 1024, seed: 7 });
    expect(out.provider).toBe('pollinations');
    expect(detectImageType(out.buffer)?.mime).toBe('image/jpeg');
    expect(calls[0]).toContain('model=flux');
  });

  it('rejects tiny/HTML Pollinations bodies and falls back to AI Horde', async () => {
    const fetchFn = jest.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('pollinations')) return res(200, '<html>blocked</html>');
      if (u.endsWith('/generate/async') && init?.method === 'POST') return new Response(JSON.stringify({ id: 'job-1' }), { status: 202 });
      if (u.includes('/generate/check/')) return new Response(JSON.stringify({ done: true }), { status: 200 });
      if (u.includes('/generate/status/')) return new Response(JSON.stringify({ generations: [{ img: 'https://cdn.example/x.png' }] }), { status: 200 });
      if (u === 'https://cdn.example/x.png') return res(200, png(20000));
      return res(404, 'no');
    }) as unknown as typeof fetch;
    const gen = new FreeImageGen({ fetchFn, pollinationsAttempts: 2, sleepFn: async () => undefined });
    const out = await gen.generate({ prompt: 'logo', width: 1024, height: 1024 });
    expect(out.provider).toBe('aihorde');
    expect(detectImageType(out.buffer)?.mime).toBe('image/png');
  });

  it('throws a clear error when every free provider fails (no stub image)', async () => {
    const fetchFn = jest.fn(async () => res(500, 'down')) as unknown as typeof fetch;
    const gen = new FreeImageGen({ fetchFn, pollinationsAttempts: 1, hordeTimeoutMs: 1, sleepFn: async () => undefined });
    await expect(gen.generate({ prompt: 'logo', width: 1024, height: 1024 })).rejects.toThrow('Không tạo được ảnh bằng dịch vụ miễn phí');
  });
});
