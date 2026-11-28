import { afterEach, describe, expect, test } from 'bun:test';
import { Flagsmith } from '@flagsmith/nodejs';
import { decider, localEvalFlagsmith } from './helpers.ts';
import { hashIdentity, callerIdentity } from '../src/identity.ts';
import { createFlagSource } from '../src/flags.ts';

const ids = (n: number) => Array.from({ length: n }, (_, i) => hashIdentity(`k:sk-user-${i}`, 'salt'));
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
function fs(...a: Parameters<typeof localEvalFlagsmith>) {
  const f = localEvalFlagsmith(...a);
  closers.push(() => f.source.close());
  return f;
}

describe('identity', () => {
  test('hashes keys, never leaks them, prefers explicit user id', () => {
    const h = new Headers({ authorization: 'Bearer sk-secret-123' });
    const byKey = callerIdentity({ headers: h }, 's')!;
    expect(byKey).toMatch(/^id_[0-9a-f]{32}$/);
    expect(byKey).not.toContain('secret');
    expect(callerIdentity({ headers: h }, 's')).toBe(byKey);
    expect(callerIdentity({ headers: h }, 'other-salt')).not.toBe(byKey);
    expect(callerIdentity({ headers: h, body: { user: 'alice' } }, 's')).toBe(hashIdentity('u:alice', 's'));
    expect(callerIdentity({ headers: new Headers({ 'x-user-id': 'alice' }) }, 's')).toBe(hashIdentity('u:alice', 's'));
    expect(callerIdentity({ headers: new Headers() }, 's')).toBeNull();
  });
});

describe('routing via Flagsmith local evaluation', () => {
  test('splits traffic per the multivariate weights (10% candidate)', async () => {
    const f = fs({ candidatePercent: 10, candidateEnabled: true });
    const d = decider(f.source);
    let cand = 0;
    for (const id of ids(5000)) if ((await d.decide(id)).variant === 'candidate') cand++;
    expect(cand / 5000).toBeGreaterThan(0.08);
    expect(cand / 5000).toBeLessThan(0.12);
  });

  test('sticky: a user gets the same variant on every request and across fresh clients', async () => {
    const a = decider(fs({ candidatePercent: 50, candidateEnabled: true }).source);
    const b = decider(fs({ candidatePercent: 50, candidateEnabled: true }).source);
    for (const id of ids(300)) {
      const first = (await a.decide(id)).variant;
      for (let i = 0; i < 3; i++) expect((await a.decide(id)).variant).toBe(first);
      expect((await b.decide(id)).variant).toBe(first); // deterministic hashing, not per-process state
    }
  });

  test('raising the rollout only moves users control -> candidate, never back', async () => {
    const f = fs({ candidatePercent: 10, candidateEnabled: true });
    const d = decider(f.source);
    const population = ids(2000);
    const before = new Map<string, string>();
    for (const id of population) before.set(id, (await d.decide(id)).variant);
    f.setDoc({ candidatePercent: 30, candidateEnabled: true });
    await f.source.updateEnvironment();
    let moved = 0;
    for (const id of population) {
      const now = (await d.decide(id)).variant;
      if (before.get(id) === 'candidate') expect(now).toBe('candidate');
      if (before.get(id) !== now) moved++;
    }
    expect(moved).toBeGreaterThan(200);
  });

  test('evaluation is local: one document fetch for thousands of decisions', async () => {
    const f = fs({ candidatePercent: 10, candidateEnabled: true });
    const d = decider(f.source);
    for (const id of ids(2000)) await d.decide(id);
    expect(f.docFetches).toBe(1);
  });

  test('kill switch sends everyone to control, and turning it back on restores the same buckets', async () => {
    const f = fs({ candidatePercent: 50, candidateEnabled: true });
    const d = decider(f.source);
    const population = ids(400);
    const before = await Promise.all(population.map(id => d.decide(id)));
    expect(before.some(x => x.variant === 'candidate')).toBe(true);

    f.setDoc({ candidatePercent: 50, candidateEnabled: false });
    await f.source.updateEnvironment();
    for (const id of population) {
      const x = await d.decide(id);
      expect(x.variant).toBe('control');
      expect(x.reason).toBe('kill_switch');
    }

    f.setDoc({ candidatePercent: 50, candidateEnabled: true });
    await f.source.updateEnvironment();
    const after = await Promise.all(population.map(id => d.decide(id)));
    expect(after.map(x => x.variant)).toEqual(before.map(x => x.variant));
  });

  test('disabled model_route or an unknown value -> control', async () => {
    const f = fs({ candidatePercent: 100, candidateEnabled: true, routeEnabled: false });
    const [id] = ids(1);
    expect(await decider(f.source).decide(id!)).toMatchObject({ variant: 'control', reason: 'flag_disabled' });
    const g = fs({ candidatePercent: 100, candidateEnabled: true, candidateValue: 'typo-route' });
    expect(await decider(g.source).decide(id!)).toMatchObject({ variant: 'control', reason: 'unknown_route' });
  });

  test('anonymous requests are never experimented on', async () => {
    const f = fs({ candidatePercent: 100, candidateEnabled: true });
    expect(await decider(f.source).decide(null)).toMatchObject({ variant: 'control', reason: 'anonymous' });
  });
});

describe('fallback when Flagsmith is unavailable', () => {
  test('unreachable from boot -> safe default (control)', async () => {
    const f = fs({ candidatePercent: 100, candidateEnabled: true });
    f.setUp(false);
    const x = await decider(f.source).decide(ids(1)[0]!);
    expect(x).toMatchObject({ variant: 'control', reason: 'flagsmith_unavailable' });
  });

  test('goes down after the first fetch -> keeps serving the last known document', async () => {
    const f = fs({ candidatePercent: 100, candidateEnabled: true });
    const d = decider(f.source);
    expect((await d.decide(ids(1)[0]!)).variant).toBe('candidate');
    f.setUp(false);
    await f.source.updateEnvironment(); // poll fails
    expect((await d.decide(ids(1)[0]!)).variant).toBe('candidate');
  });

  test('slow flag evaluation blows the decision budget -> control, request is not held hostage', async () => {
    const slow = { getIdentityFlags: () => new Promise<never>(() => {}) };
    const t0 = performance.now();
    const x = await decider(slow, { timeoutMs: 50 }).decide('id_x');
    expect(performance.now() - t0).toBeLessThan(500);
    expect(x).toMatchObject({ variant: 'control', reason: 'flagsmith_unavailable' });
  });

  test('throwing source -> control', async () => {
    const bad = { getIdentityFlags: async () => { throw new Error('boom'); } };
    expect((await decider(bad).decide('id_x')).variant).toBe('control');
  });

  test('no Flagsmith configured at all -> control', async () => {
    expect(createFlagSource({ refreshSeconds: 60, enableEvents: false })).toBeNull();
    expect(await decider(null).decide('id_x')).toMatchObject({ variant: 'control', reason: 'flagsmith_unavailable' });
  });

  test('offline mode reads an environment document from disk', async () => {
    const path = `/tmp/flagged-router-offline-${process.pid}.json`;
    const { buildEnvironmentDocument } = await import('../src/envdoc.ts');
    await Bun.write(path, JSON.stringify(buildEnvironmentDocument({ candidatePercent: 100, candidateEnabled: true })));
    const src = createFlagSource({ offlineFile: path, refreshSeconds: 60, enableEvents: false });
    expect((await decider(src).decide('id_offline')).variant).toBe('candidate');
  });
});

describe('Flagsmith Experimentation exposures', () => {
  test('enrolled identities record a $flag_exposure with their variant; kill switch records none', async () => {
    const f = fs({ candidatePercent: 50, candidateEnabled: true, experiment: { id: 9, name: 'exp' } }, { enableEvents: true });
    const d = decider(f.source, { emitExposures: true });
    const population = ids(100);
    const decisions = await Promise.all(population.map(id => d.decide(id)));
    expect(decisions.every(x => x.inExperiment && x.experimentId === 9)).toBe(true);
    await (f.source as unknown as Flagsmith).flushEvents();
    const exp = f.events.filter(e => e.event === '$flag_exposure');
    expect(exp.length).toBe(100);
    for (const e of exp) {
      const dd = decisions[population.indexOf(e.identifier)]!;
      expect(e.feature_name).toBe('model_route');
      expect(e.value).toBe(dd.flagVariant);
    }
    // raw keys never reach Flagsmith
    expect(JSON.stringify(f.events)).not.toContain('sk-user');

    f.setDoc({ candidatePercent: 50, candidateEnabled: false, experiment: { id: 9, name: 'exp' } });
    await f.source.updateEnvironment();
    f.events.length = 0;
    await d.decide(hashIdentity('k:new-user', 'salt'));
    await (f.source as unknown as Flagsmith).flushEvents();
    expect(f.events.filter(e => e.event === '$flag_exposure').length).toBe(0);
  });
});
