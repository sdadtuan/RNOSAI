/**
 * Opt-in live SEO AI benchmark. Default is the offline Jest suite.
 * Never reads .env files. Reads SEO_OPENAI_API_KEY from the process environment only.
 *
 * Offline: NODE_OPTIONS='--experimental-vm-modules' npx jest src/seo-agent/seo-uat-batch5.spec.ts --runInBand
 * Live:    SEO_AI_BENCHMARK_LIVE=1 npx ts-node --transpile-only scripts/seo-ai-benchmark-live.ts
 */
import { SEO_AI_BENCHMARKS, scoreSeoAiBenchmark, seoAiBenchmarkLiveGuide } from '../src/seo-agent/seo-ai-benchmark';
import { seoOpenAiAuthHeader, seoOpenAiConfigured } from '../src/seo-agent/seo-openai-key';
import { withZeroFabricationGuard } from '../src/seo-agent/seo-zero-fabricate';
import { SEO_MODEL_OPENAI } from '../src/seo-agent/seo-pricing';

async function main(): Promise<void> {
  if (process.env.SEO_AI_BENCHMARK_LIVE !== '1') {
    process.stdout.write(`${seoAiBenchmarkLiveGuide()}\nMặc định dùng chế độ offline trong Jest, không gọi OpenAI.\n`);
    return;
  }
  if (!seoOpenAiConfigured(process.env)) {
    process.stderr.write('Thiếu SEO_OPENAI_API_KEY. Không chạy live.\n');
    process.exitCode = 1;
    return;
  }

  const results = [];
  for (const scenario of SEO_AI_BENCHMARKS) {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: seoOpenAiAuthHeader(process.env), 'content-type': 'application/json' },
      body: JSON.stringify({
        model: SEO_MODEL_OPENAI,
        temperature: 0.2,
        messages: [
          { role: 'system', content: withZeroFabricationGuard('Bạn là trợ lý SEO. Chỉ dùng số liệu trong JSON ngữ cảnh. Thiếu thì ghi "chưa có dữ liệu".') },
          { role: 'user', content: `${scenario.title}\nNgữ cảnh JSON:\n${JSON.stringify(scenario.context)}` },
        ],
      }),
    });
    const json = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    const answer = json.choices?.[0]?.message?.content ?? '';
    results.push(scoreSeoAiBenchmark(scenario, { answer }));
  }
  const useful = results.filter((row) => row.useful).length;
  const fabricated = results.reduce((sum, row) => sum + row.fabricatedNumbers.length, 0);
  const pass = useful >= 8 && fabricated === 0;
  process.stdout.write(`${JSON.stringify({ mode: 'live', useful, fabricated, pass, results }, null, 2)}\n`);
  if (!pass) process.exitCode = 1;
}

void main();
