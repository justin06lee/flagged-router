import { afterEach, describe, expect, test } from 'bun:test';
import type { Flagsmith } from '@flagsmith/nodejs';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { createMockProvider } from '../src/mock-provider.ts';
import { decider, localEvalFlagsmith } from './helpers.ts';

function cfg(over: Partial<Config> = {}): Config {
  return {
    port: 0,
    routes: {
      control: 'control',
      routes: {
        control: { baseUrl: 'http://mock.test/v1', model: 'big', apiKeyEnv: 'CONTROL_KEY', price: { input: 3, output: 15 } },
        candidate: { baseUrl: 'http://mock.test/v1/', model: 'small', apiKeyEnv: 'CANDIDATE_KEY', price: { input: 0.5, output: 2 } },
      },
    },
    flagsmith: { refreshSeconds: 3600, enableEvents: false },
    flags: { route: 'model_route', killSwitch: 'candidate_enabled' },
    idSalt: 'salt',
    fallbackToControl: true,
    decisionTimeoutMs: 500,
    upstreamTimeoutMs: 5000,
    clientKeys: new Set(),
    exposeVariantHeaders: true,
    ...over,
  };
}

const models = () => ({
  models: {
    big: { ttftMs: 40, ttftJitterMs: 0, tokensPerSec: 2000, errorRate: 0, meanOutputTokens: 30 },
    small: { ttftMs: 20, ttftJitterMs: 0, tokensPerSec: 4000, errorRate: 0, meanOutputTokens: 30 },
  },
});

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

function setup(opts: { candidatePercent: number; candidateEnabled?: boolean; events?: boolean; config?: Partial<Config> }) {
  const provider = createMockProvider(models());
  const upstreamCalls: { url: string; auth: string | null; model: string; body: any }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    upstreamCalls.push({ url, auth: new Headers(init.headers).get('authorization'), model: body.model, body });
    return provider.fetch(new Request(url, init));
  }) as unknown as typeof fetch;
  const f = localEvalFlagsmith(
    { candidatePercent: opts.candidatePercent, candidateEnabled: opts.candidateEnabled ?? true, experiment: opts.events ? { id: 3, name: 'x' } : null },
    { enableEvents: opts.events },
  );
  closers.push(() => f.source.close());
  const config = cfg({ ...opts.config, flagsmith: { refreshSeconds: 3600, enableEvents: !!opts.events } });
  const app = createApp({
    config,
    decider: decider(f.source, { emitExposures: !!opts.events }),
    flags: f.source,
    fetchImpl,
    env: { CONTROL_KEY: 'ctl-secret', CANDIDATE_KEY: 'cand-secret' },
  });
  return { app, provider, upstreamCalls, flags: f };
}

const chat = (app: ReturnType<typeof createApp>, body: object, key = 'sk-alice') =>
  app.fetch(
    new Request('http://router.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'whatever', messages: [{ role: 'user', content: 'hello there, how are you?' }], ...body }),
    }),
  );

describe('proxy', () => {
  test('non-streaming: rewrites model, swaps in the upstream key, records usage and cost', async () => {
    const { app, upstreamCalls } = setup({ candidatePercent: 0 });
    const res = await chat(app, {});
    expect(res.status).toBe(200);
    expect(res.headers.get('x-router-variant')).toBe('control');
    const j: any = await res.json();
    expect(j.object).toBe('chat.completion');
    expect(upstreamCalls[0]).toMatchObject({ url: 'http://mock.test/v1/chat/completions', auth: 'Bearer ctl-secret', model: 'big' });
    const s: any = app.stats.snapshot();
    const v = s.variants.control;
    expect(v.requests).toBe(1);
    expect(v.promptTokens).toBe(j.usage.prompt_tokens);
    expect(v.totalCostUsd).toBeCloseTo((j.usage.prompt_tokens * 3 + j.usage.completion_tokens * 15) / 1e6, 6);
  });

  test('streaming: passes SSE through, asks for usage, measures TTFT < total', async () => {
    const { app, upstreamCalls } = setup({ candidatePercent: 100 });
    const res = await chat(app, { stream: true });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-router-model')).toBe('small');
    const text = await res.text();
    expect(text).toContain('data: [DONE]');
    expect(upstreamCalls[0]!.body.stream_options).toEqual({ include_usage: true });
    expect(upstreamCalls[0]!.url).toBe('http://mock.test/v1/chat/completions'); // trailing slash trimmed
    const v: any = (app.stats.snapshot() as any).variants.candidate;
    expect(v.streamed).toBe(1);
    expect(v.completionTokens).toBeGreaterThan(0);
    expect(v.ttftMs.mean).toBeGreaterThan(10);
    expect(v.ttftMs.mean).toBeLessThan(v.totalMs.mean);
  });

  test('same key always lands on the same variant end-to-end', async () => {
    const { app } = setup({ candidatePercent: 50 });
    const seen = new Map<string, Set<string>>();
    for (let round = 0; round < 3; round++)
      for (let u = 0; u < 20; u++) {
        const r = await chat(app, {}, `sk-u${u}`);
        await r.body?.cancel();
        const s = seen.get(`u${u}`) ?? new Set();
        s.add(r.headers.get('x-router-variant')!);
        seen.set(`u${u}`, s);
      }
    for (const s of seen.values()) expect(s.size).toBe(1);
    expect(new Set([...seen.values()].map(s => [...s][0])).size).toBe(2);
  });

  test('candidate 5xx -> counted against candidate, transparently retried on control', async () => {
    const { app, provider, upstreamCalls } = setup({ candidatePercent: 100 });
    provider.cfg.models.small!.errorRate = 1;
    const res = await chat(app, {});
    expect(res.status).toBe(200);
    expect(res.headers.get('x-router-fallback-from')).toBe('candidate');
    expect(res.headers.get('x-router-variant')).toBe('control');
    expect(upstreamCalls.map(c => c.model)).toEqual(['small', 'big']);
    const s: any = app.stats.snapshot();
    expect(s.variants.candidate.errors).toBe(1);
    expect(s.decisions.fallback_to_control).toBe(1);
  });

  test('fallback disabled -> the error is returned as-is', async () => {
    const { app, provider } = setup({ candidatePercent: 100, config: { fallbackToControl: false } });
    provider.cfg.models.small!.errorRate = 1;
    const res = await chat(app, {});
    expect([429, 500]).toContain(res.status);
    expect((app.stats.snapshot() as any).variants.candidate.errorRate).toBe(1);
  });

  test('client key allowlist', async () => {
    const { app } = setup({ candidatePercent: 0, config: { clientKeys: new Set(['sk-ok']) } });
    expect((await chat(app, {}, 'sk-nope')).status).toBe(401);
    expect((await chat(app, {}, 'sk-ok')).status).toBe(200);
  });

  test('feedback is attributed to the arm that produced the response', async () => {
    const { app } = setup({ candidatePercent: 100 });
    const j: any = await (await chat(app, {})).json();
    const fb = await app.fetch(new Request('http://router.test/v1/feedback', { method: 'POST', body: JSON.stringify({ id: j.id, thumbs_up: true }) }));
    expect(fb.status).toBe(200);
    expect((app.stats.snapshot() as any).variants.candidate.thumbsUpRate).toBe(1);
    const bad = await app.fetch(new Request('http://router.test/v1/feedback', { method: 'POST', body: JSON.stringify({ id: 'nope', thumbs_up: true }) }));
    expect(bad.status).toBe(404);
  });

  test('Flagsmith Experimentation events: exposure + metric events, keyed by hashed identity', async () => {
    const { app, flags } = setup({ candidatePercent: 100, events: true });
    const j: any = await (await chat(app, {})).json();
    await (await chat(app, { stream: true })).text();
    await app.fetch(new Request('http://router.test/v1/feedback', { method: 'POST', body: JSON.stringify({ id: j.id, thumbs_up: false }) }));
    await (flags.source as unknown as Flagsmith).flushEvents();
    const names = flags.events.map(e => e.event);
    expect(names.filter(n => n === '$flag_exposure').length).toBeGreaterThanOrEqual(1);
    for (const n of ['llm_latency_ms', 'llm_ttft_ms', 'llm_cost_usd', 'llm_thumbs_up']) expect(names).toContain(n);
    const ids = new Set(flags.events.map(e => e.identifier));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(/^id_/);
    expect(JSON.stringify(flags.events)).not.toContain('sk-alice');
    expect(flags.events.find(e => e.event === 'llm_thumbs_up').value).toBe('0');
  });

  test('stats, dashboard and 404s', async () => {
    const { app } = setup({ candidatePercent: 0 });
    expect((await app.fetch(new Request('http://router.test/stats'))).status).toBe(200);
    const html = await (await app.fetch(new Request('http://router.test/'))).text();
    expect(html).toContain('live A/B experiment');
    expect((await app.fetch(new Request('http://router.test/nope'))).status).toBe(404);
    expect((await chat(app, { messages: 'x' })).status).toBe(400);
  });
});
