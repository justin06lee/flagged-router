import { Flagsmith } from '@flagsmith/nodejs';
import { buildEnvironmentDocument, type DocOptions } from '../src/envdoc.ts';
import { Decider, type FlagSource } from '../src/flags.ts';
import { createFlagSource } from '../src/flags.ts';

/** A real Flagsmith SDK client in local-evaluation mode, fed a mutable environment document. */
export function localEvalFlagsmith(opts: DocOptions, extra: { enableEvents?: boolean } = {}) {
  let doc: unknown = buildEnvironmentDocument(opts);
  let up = true;
  const events: any[] = [];
  let docFetches = 0;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u.includes('/v1/events')) {
      events.push(...JSON.parse(String(init?.body)).events);
      return new Response(null, { status: 202 });
    }
    if (!up) throw new Error('ECONNREFUSED');
    docFetches++;
    return new Response(JSON.stringify(doc), { status: 200 });
  }) as typeof fetch;
  const source = createFlagSource(
    {
      environmentKey: 'ser.test',
      apiUrl: 'http://flagsmith.test/api/v1/',
      refreshSeconds: 3600,
      enableEvents: !!extra.enableEvents,
      eventsApiUrl: 'http://events.test/',
    },
    fetchImpl,
  ) as FlagSource & Flagsmith;
  return {
    source,
    events,
    get docFetches() {
      return docFetches;
    },
    setDoc(o: DocOptions) {
      doc = buildEnvironmentDocument(o);
    },
    setUp(v: boolean) {
      up = v;
    },
  };
}

export function decider(source: FlagSource | null, o: Partial<ConstructorParameters<typeof Decider>[1]> = {}) {
  return new Decider(source, {
    routeFlag: 'model_route',
    killSwitchFlag: 'candidate_enabled',
    control: 'control',
    routes: new Set(['control', 'candidate']),
    timeoutMs: 500,
    emitExposures: false,
    ...o,
  });
}
