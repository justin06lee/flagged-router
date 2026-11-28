import { createApp } from './app.ts';
import { loadConfig, type Config } from './config.ts';
import { createFlagSource, Decider } from './flags.ts';

export function startRouter(config: Config = loadConfig()) {
  const flags = createFlagSource(config.flagsmith);
  const decider = new Decider(flags, {
    routeFlag: config.flags.route,
    killSwitchFlag: config.flags.killSwitch,
    control: config.routes.control,
    routes: new Set(Object.keys(config.routes.routes)),
    timeoutMs: config.decisionTimeoutMs,
    emitExposures: config.flagsmith.enableEvents,
  });
  // Warm the environment document so the first real request doesn't pay for the fetch.
  void flags?.getIdentityFlags('warmup').catch(() => {});

  const app = createApp({ config, decider, flags });
  const server = Bun.serve({ port: config.port, idleTimeout: 255, fetch: app.fetch });
  const mode = config.flagsmith.offlineFile
    ? `offline document ${config.flagsmith.offlineFile}`
    : config.flagsmith.environmentKey
      ? `local evaluation via ${config.flagsmith.apiUrl ?? 'Flagsmith cloud'}`
      : 'NOT CONFIGURED (all traffic -> control)';
  console.log(`[router] listening on http://localhost:${server.port}  flags: ${mode}  events: ${config.flagsmith.enableEvents ? 'on' : 'off'}`);

  const shutdown = async () => {
    await flags?.close?.();
    server.stop();
  };
  return { server, app, shutdown };
}

if (import.meta.main) {
  const { shutdown } = startRouter();
  for (const sig of ['SIGINT', 'SIGTERM'] as const)
    process.on(sig, async () => {
      await shutdown(); // flushes buffered Flagsmith events
      process.exit(0);
    });
}
