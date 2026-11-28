// A fake OpenAI-compatible provider with a per-model "personality": latency, speed, error rate,
// answer length and (for the simulator) how often users like the answer. Lets the whole demo run
// with zero API keys. Behaviour can be changed live: POST /_mock/models/<name> {"errorRate": 0.3}

import { readFileSync } from 'node:fs';

export interface MockModel {
  ttftMs: number; // mean time to first token
  ttftJitterMs?: number;
  tokensPerSec: number;
  errorRate: number; // 0..1, returned as HTTP 500/429 before any bytes
  meanOutputTokens: number;
  /** Probability a simulated user gives a thumbs up. Read by the simulator, not the provider. */
  quality?: number;
}

export interface MockConfig {
  models: Record<string, MockModel>;
}

export function loadMockConfig(path = 'demo/mock-models.json'): MockConfig {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const WORDS =
  'the router keeps each user on one variant so the comparison stays clean while flags decide who sees the candidate model and metrics accumulate per arm until the difference is clear enough to act on'.split(
    ' ',
  );

const sleep = (ms: number) => new Promise(r => setTimeout(r, Math.max(0, ms)));
const gauss = () => {
  const u = 1 - Math.random();
  const v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};

export function createMockProvider(cfg: MockConfig, opts: { speedup?: number } = {}) {
  const speed = opts.speedup ?? 1;
  let seq = 0;
  return {
    cfg,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const live = url.pathname.match(/^\/_mock\/models\/([^/]+)$/);
      if (live && req.method === 'POST') {
        const name = decodeURIComponent(live[1]!);
        const m = cfg.models[name];
        if (!m) return new Response('unknown model', { status: 404 });
        Object.assign(m, await req.json());
        console.log(`[mock-provider] ${name} ->`, m);
        return Response.json({ [name]: m });
      }
      if (url.pathname === '/_mock/models') return Response.json(cfg);
      if (!(req.method === 'POST' && url.pathname.endsWith('/chat/completions'))) return new Response('not found', { status: 404 });

      const body = (await req.json()) as any;
      const m = cfg.models[body.model];
      if (!m) return Response.json({ error: { message: `model ${body.model} not found` } }, { status: 404 });

      const ttft = Math.max(20, m.ttftMs + gauss() * (m.ttftJitterMs ?? m.ttftMs * 0.25)) / speed;
      if (Math.random() < m.errorRate) {
        await sleep(ttft * 0.5);
        const status = Math.random() < 0.3 ? 429 : 500;
        return Response.json({ error: { message: 'mock upstream failure', type: 'server_error' } }, { status });
      }

      const prompt = (body.messages ?? []).map((x: any) => String(x.content ?? '')).join(' ');
      const promptTokens = Math.ceil(prompt.length / 4) + 8;
      const outTokens = Math.max(5, Math.round(m.meanOutputTokens * (0.6 + Math.random() * 0.8)));
      const words = Array.from({ length: outTokens }, (_, i) => WORDS[(i + seq) % WORDS.length]);
      const id = `chatcmpl-mock-${Date.now().toString(36)}-${(seq++).toString(36)}`;
      const created = Math.floor(Date.now() / 1000);
      const usage = { prompt_tokens: promptTokens, completion_tokens: outTokens, total_tokens: promptTokens + outTokens };
      const perTokenMs = 1000 / m.tokensPerSec / speed;

      if (!body.stream) {
        await sleep(ttft + perTokenMs * outTokens);
        return Response.json({
          id,
          object: 'chat.completion',
          created,
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: words.join(' ') }, finish_reason: 'stop' }],
          usage,
        });
      }

      const enc = new TextEncoder();
      const sse = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
      const chunk = (delta: object, finish: string | null = null) => ({
        id,
        object: 'chat.completion.chunk',
        created,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      const stream = new ReadableStream<Uint8Array>({
        async start(c) {
          await sleep(ttft);
          c.enqueue(sse(chunk({ role: 'assistant', content: '' })));
          // Emit in bursts of ~5 tokens to keep timer overhead down.
          for (let i = 0; i < words.length; i += 5) {
            c.enqueue(sse(chunk({ content: (i ? ' ' : '') + words.slice(i, i + 5).join(' ') })));
            await sleep(perTokenMs * 5);
          }
          c.enqueue(sse(chunk({}, 'stop')));
          if (body.stream_options?.include_usage) c.enqueue(sse({ ...chunk({}), choices: [], usage }));
          c.enqueue(enc.encode('data: [DONE]\n\n'));
          c.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
  };
}

if (import.meta.main) {
  const port = Number(process.env.MOCK_PROVIDER_PORT ?? 9100);
  const p = createMockProvider(loadMockConfig(process.env.MOCK_MODELS_FILE), { speedup: Number(process.env.MOCK_SPEEDUP ?? 1) });
  Bun.serve({ port, fetch: p.fetch, idleTimeout: 255 });
  console.log(`[mock-provider] OpenAI-compatible mock on http://localhost:${port}/v1  models: ${Object.keys(p.cfg.models).join(', ')}`);
}
