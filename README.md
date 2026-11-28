# flagged-router

**A/B test LLM models on live traffic, with Flagsmith deciding who gets which model.**

`flagged-router` is a small OpenAI-compatible proxy (`POST /v1/chat/completions`, streaming and non-streaming). Point your app at it instead of your provider. A Flagsmith multivariate flag assigns each user to the **control** model or a **candidate** model. Each user stays on one arm. The router records latency, time to first token, errors, tokens, cost and user feedback per arm, and tells you whether the candidate is actually better. A second flag is a kill switch that sends everyone back to control within one poll interval.

![dashboard](docs/dashboard.png)

## The problem

"Should we switch to the cheaper model?" usually gets settled by vibes or an offline eval. Neither tells you what happens to **your** users' latency, error rate, bill and satisfaction. Switching for everyone at once is risky. Switching per request (random routing) mixes the experience within a single user session and contaminates the comparison. What you want:

- a **sticky, gradual** split (1% → 10% → 50%) by user,
- an **instant off switch** that needs no deploy,
- **numbers per arm** with a significance readout, so you know when to stop,
- and **no new per-request dependency** in the hot path.

Feature flags already solve the first two. Flagsmith's local-evaluation SDK solves the last one. This project adds the proxy and the measurement.

## How it works

```mermaid
flowchart LR
    app[Your app / SDK<br/>OpenAI-compatible client] -->|POST /v1/chat/completions| R

    subgraph R[flagged-router]
      id[hash API key / user id<br/>sha256 + salt] --> eval
      eval[Flagsmith SDK<br/>local evaluation<br/>in-process] -->|candidate_enabled?<br/>model_route = control / candidate| route
      route[route + rewrite model<br/>swap upstream key] --> meter[stream tee:<br/>TTFT, total, tokens,<br/>cost, errors]
      meter --> stats[(per-arm stats<br/>+ significance)]
    end

    route -->|control| A[Provider A<br/>any OpenAI-compatible URL]
    route -->|candidate| B[Provider B<br/>any OpenAI-compatible URL]

    FS[(Flagsmith)] -. environment document,<br/>polled every N s .-> eval
    meter -. exposure + metric events<br/>(hashed id only, optional) .-> FS
    stats --> dash[/ dashboard + /stats /]
```

1. **Identity.** The router derives a stable identity: the OpenAI `user` field if present, else `X-User-Id`, else the bearer API key. It hashes this with a salt (`id_<sha256…>`). Raw keys and user ids never leave the process.
2. **Decision, in-process.** The Flagsmith Node SDK runs in **local evaluation** mode. It downloads the environment document every `FLAGSMITH_REFRESH_SECONDS` and evaluates flags in memory. No network call per request, and identities are not sent to Flagsmith for evaluation. Bucketing is Flagsmith's deterministic hash of (feature, identity), so a user keeps their arm across requests, processes and restarts. Raising the rollout only moves users from control to candidate, never back.
3. **Fail closed.** Control is served if any of these hold:
   - `candidate_enabled` is off or missing
   - `model_route` is disabled or names an unknown route
   - the request is anonymous
   - Flagsmith was never reachable
   - evaluation exceeds `DECISION_TIMEOUT_MS` (250 ms)

   If Flagsmith goes down *after* the first fetch, the SDK keeps serving the last known document.
4. **Proxy.** The router rewrites `model`, swaps in the upstream key (from env, named in `routes.json`) and forwards the request. For streams it asks for `stream_options.include_usage`, so token counts and cost are exact. It tees the SSE stream to measure TTFT without buffering. If the candidate fails before sending any bytes (5xx, 429, timeout), the failure is counted **against the candidate** and the request is transparently retried on control. Users see a slower answer, not an error. Turn this off with `FALLBACK_TO_CONTROL=false`.
5. **Measure.** It records per-arm requests, users, errors, TTFT and total latency (mean, 95% CI, p50, p95), tokens, cost (from `price` in `routes.json`) and 👍 rate (from `POST /v1/feedback`). The comparison runs every candidate against control:
   - two-proportion z-test for error rate and 👍 rate
   - Welch comparison of means (normal approximation) for latency and cost
   - "chance candidate is better" (normal-approximation posterior)

   A metric is marked better or worse at ≥95% / ≤5% once each arm has 30+ samples.
6. **Report into Flagsmith (optional).** With `FLAGSMITH_EVENTS=true` the router sends Flagsmith Experimentation events, all keyed by the hashed identity:
   - a `$flag_exposure` when an enrolled identity is actually served its arm (not when the kill switch overrides it)
   - metric events `llm_cost_usd`, `llm_ttft_ms`, `llm_latency_ms`, `llm_error` and `llm_thumbs_up`

   Flagsmith then computes its own Bayesian experiment results on the same data.

## Quick start (zero API keys)

Requires [Bun](https://bun.sh) ≥ 1.1.

```bash
bun install
bun test             # 36 tests: stickiness, kill switch, fallback, stats math, proxy, events
bun run demo         # mock Flagsmith + mock provider + router + traffic simulator
open http://localhost:8787
```

The demo runs the **real** Flagsmith SDK in local-evaluation mode. Its only stand-in is a local mock of the two Flagsmith endpoints it calls (`/api/v1/environment-document/` and `/v1/events`), served from `demo/environment.json`. The mock provider has two models with different latency, speed, error rate, price and answer quality (`demo/mock-models.json`). Flip flags from another terminal, the way you would in the Flagsmith dashboard:

```bash
bun run flag status
bun run flag split 30        # 30% of users on the candidate
bun run flag kill            # candidate_enabled OFF -> everyone on control within ~3 s
bun run flag restore         # back on; every user returns to the same arm as before
curl -s localhost:9200/_mock/events   # what would have been sent to Flagsmith Experimentation
```

Make the candidate misbehave live and watch the error-rate verdict turn red:

```bash
curl -XPOST localhost:9100/_mock/models/small-model -d '{"errorRate": 0.3}'
```

Run pieces separately: `bun run mock:flagsmith`, `bun run mock:provider`, `bun start` (reads `.env`), `bun run simulate -- --users 200 --rps 15 --duration 120`.

## Using it with real providers and a real Flagsmith project

### 1. Flagsmith setup

In your Flagsmith project / environment:

| Flag | Type | Value(s) | Meaning |
|---|---|---|---|
| `model_route` | **Multivariate**, enabled | control value **`control`**; add a variation with value **`candidate`** and key **`candidate`** at e.g. **10%** (Experimentation reports arms by variation key; without one the candidate arm logs no exposures) | Which route a user gets. Values must be route names from `routes.json`. |
| `candidate_enabled` | Boolean (standard), **enabled** | none | Kill switch. Turn it **off** and everyone is on control at the next poll. |

Then go to **Environment settings → Keys → Create server-side key** (`ser.…`). Local evaluation requires a server-side key. Put it in `FLAGSMITH_ENVIRONMENT_KEY`.

To have Flagsmith analyse the experiment too (Flagsmith Experimentation):

1. **Environment settings → Warehouse →** enable the Flagsmith-managed warehouse, or connect your own.
2. **Create metrics.** Event names must match exactly:

   | Event | Aggregation | Direction |
   |---|---|---|
   | `llm_cost_usd` | Mean | decrease (**primary**) |
   | `llm_thumbs_up` | Mean (value 1/0) | should not decrease |
   | `llm_error` | Occurrence | should not increase |
   | `llm_ttft_ms` | Mean | should not increase |
   | `llm_latency_ms` | Mean | informational |

3. **Create an experiment** on `model_route`. Use the hypothesis in [the experiment](#the-experiment), pick a rollout % and split, then launch.
4. Set `FLAGSMITH_EVENTS=true` on the router.

### 2. Router setup

```bash
cp routes.example.json routes.json    # two OpenAI-compatible upstreams + prices (USD / 1M tokens)
cp .env.example .env                  # FLAGSMITH_ENVIRONMENT_KEY, ROUTER_ID_SALT, CONTROL_API_KEY, CANDIDATE_API_KEY
bun start
```

```jsonc
// routes.json — any OpenAI-compatible base URL; keys come from the env vars named here
{
  "control": "control",
  "routes": {
    "control":   { "baseUrl": "https://api.provider-a.example/v1", "model": "provider-a-large",  "apiKeyEnv": "CONTROL_API_KEY",   "price": { "input": 3.0, "output": 15.0 } },
    "candidate": { "baseUrl": "https://api.provider-b.example/v1", "model": "provider-b-medium", "apiKeyEnv": "CANDIDATE_API_KEY", "price": { "input": 0.6, "output": 2.4 } }
  }
}
```

You can have more than two routes: add a variation to `model_route` per route.

Point clients at the router:

```ts
const client = new OpenAI({ baseURL: 'http://localhost:8787/v1', apiKey: userKey }); // userKey identifies the user
await client.chat.completions.create({ model: 'anything', messages, stream: true, user: 'user-123' });
```

Optional: send feedback for a response with `POST /v1/feedback {"id": "<chat completion id>", "thumbs_up": true}`.

### Endpoints

| | |
|---|---|
| `POST /v1/chat/completions` | the proxy (streaming + non-streaming) |
| `POST /v1/feedback` | thumbs up/down for a response id, attributed to the arm that produced it |
| `GET /` | dashboard |
| `GET /stats` · `POST /stats/reset` | JSON stats / reset (protect with `ROUTER_ADMIN_TOKEN`) |
| `GET /healthz`, `GET /v1/models` | health, model list stub |

Response headers `x-router-variant`, `x-router-model`, `x-router-reason` and `x-router-fallback-from` show what happened. Disable them with `EXPOSE_VARIANT_HEADERS=false`.

## The experiment

**Hypothesis.** Moving traffic to a cheaper candidate model cuts cost per request by ≥ 30%. It must not lower the 👍 rate, raise the error rate, or slow time to first token.

- **Primary metric:** cost per request.
- **Guardrails:** error rate, 👍 rate, TTFT.
- **Unit of assignment:** a hashed user/API key.
- **Decision rule:** ship the candidate (raise `model_route` to 100% candidate, or make it the control value) when cost is "candidate better" and no guardrail is "candidate worse". Hit the kill switch if a guardrail turns red.

In the run shown in the screenshot (mock models configured at 2% vs 3% error, see `demo/mock-models.json`), the candidate comes out **~85% cheaper** and **~40% faster to first token**, with a 👍 rate that is statistically indistinguishable. Its error rate, though, is flagged as significantly worse (1.2% vs 5.7% on that sample). The fallback-to-control hides those errors from users but costs them latency. The right call from that data is "not yet": fix or retry-tune the candidate, then re-run. That is the kind of answer this tool exists to produce. Re-runs will vary, since the simulator is random.

## Built for production

flagged-router was built to sit in front of a real AI coding product's model proxy: a slice of traffic goes to the candidate model, the rest stays on the current default, and `candidate_enabled` is the kill switch. Everything is configured through `routes.json` and env vars, so pointing it at real upstreams needs no code change. The results in this repo come from the built-in traffic simulator, not from real users.

## Privacy and safety notes

- Flag evaluation is local. Flagsmith never receives identities or traits for evaluation.
- When `FLAGSMITH_EVENTS=true`, events carry only the salted hash, the arm, and numeric values: no prompts, completions, keys or IPs.
- No upstream keys live in config files: `routes.json` names env vars.
- Anonymous requests (no key, no user) are never experimented on.

## Limitations

- Stats are in-memory per process. Run one router per experiment, or use Flagsmith Experimentation (`FLAGSMITH_EVENTS=true`) as the aggregated source of truth across replicas.
- The built-in significance tests treat requests as independent. Heavy users contribute many correlated requests, so treat borderline results with care. Flagsmith's analysis is per identity and does not have this problem.
- TTFT is measured on streaming requests only. Cost uses provider-reported usage when available, and a ~4 chars/token estimate otherwise.
- A candidate stream that fails *after* the first byte can't be retried on control. The failure is recorded and passed through.

## Project layout

```
src/server.ts         entry point (Bun.serve)
src/app.ts            HTTP routes, proxy flow, metrics + Flagsmith events
src/flags.ts          Flagsmith client (local eval / offline) + the routing decision
src/proxy.ts          upstream call, SSE tee, usage extraction
src/stats.ts          per-arm metrics, z-test, Welch, CIs, verdicts
src/identity.ts       salted identity hashing
src/dashboard.html    the dashboard (no build step, no deps)
src/mock-provider.ts  OpenAI-compatible mock with per-model behaviour
src/mock-flagsmith.ts local stand-in for the environment-document + events endpoints
src/envdoc.ts         builds Flagsmith environment documents (tests + demo)
scripts/              demo, traffic simulator, flag flipper
tests/                bun test suites
```

The only runtime dependency is `@flagsmith/nodejs`. MIT licensed.
