# Krikbuzz Live

A mobile-first live cricket match centre built with the MERN stack (JavaScript ESM), native WebSockets (`ws`), React 19, Vite 6, and Tailwind CSS v4.

## Current Stage: Stages 0–10 implemented

- **Auth & roles** — signup/login with JWT, bcrypt hashing, `admin` seeding, role checks (signup always creates `fan`).
- **Live match simulator** — fictional T20 (`demo`) loops every 2.5s; `applyBall` is a pure scoring engine; state rebuilds from saved balls on boot; `seq` never resets across overs, innings, cycles, or restarts.
- **Realtime WebSocket feed** — `/ws?matchId=demo&since=<seq>` with authoritative replay, buffering/dedupe during replay-vs-live races, heartbeat, slow-client termination, and unknown-match rejection.
- **Predictions** — single open window (next over), server-side validation, 10/3/0 scoring, idempotent scoring, leaderboard broadcasts, voiding on restart/unbowled overs, and `GET /api/matches/:id/predictions/me` for the user's picks + results.
- **Chat** — per-user rate limit (5 msgs / 10s), local EN/Hindi/Hinglish abuse list + optional LLM moderation, prompt-injection resistant, 300-char limit.
- **Grounded AI** — optional LLM adapter (Gemini or OpenAI-compatible, including custom `LLM_BASE_URL`) with template/keyword fallbacks; commentary numbers and Ask answers are guard-railed against live match data; innings summaries are computed in code and persisted.
- **Client** — scoreboard, live feed, scorecard (this over / last over / target / required RR), predictions with login-resume and scored results, chat with preserved drafts, Ask with suggested questions, innings summaries, accessible tabs and announcements.
- **PWA / offline scorecard** — installable manifest + icons, service worker app-shell precache, and a stale-marked last scorecard snapshot that opens when offline (see below).
- **Engineering** — single `composeServer` composition root shared by production and e2e tests; Vitest/Supertest suites; 50-client, 3-minute-minimum load test in `scripts/loadtest.js` that measures live latency separately from replay.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser — React 19 + Vite 6 + Tailwind v4"]
    UI["App shell / accessible tabs<br/>scoreboard, feed, scorecard,<br/>predictions, chat, Ask, summaries"]
    Sock["useMatchSocket<br/>latest 300 balls + since cursor"]
    PWA["Service worker +<br/>last scorecard snapshot (stale)"]
  end

  subgraph Service["Single Node.js service — Express 4 + native ws"]
    HTTP["REST /api/*<br/>auth, matches, predictions,<br/>chat, ask, admin simulate"]
    Hub["/ws hub<br/>replay-before-live buffer,<br/>dedupe, heartbeat, slow-client cut"]
    Sim["Simulator + pure scoring engine<br/>demo T20 ball every 2.5s"]
    AI["AI layer<br/>commentary queue, Ask, summaries,<br/>request budget + LLM adapter"]
    Compose["composeServer<br/>(single composition root)"]
  end

  DB[("MongoDB<br/>matches, balls, users,<br/>predictions, chat, summaries")]
  LLM["Optional external LLM<br/>Groq / Gemini / OpenAI-compatible<br/>(templates + keyword fallback)"]

  UI --> HTTP
  UI --> Sock
  PWA -. app shell / static assets .-> UI
  Sock <-->|"WSS ?matchId=&since=seq"| Hub
  HTTP --> Compose
  Hub --> Compose
  Compose --> Sim
  Compose --> AI
  Sim --> DB
  HTTP --> DB
  AI --> DB
  Sim -->|"ball / prediction_window"| Hub
  AI -->|"commentary / summary"| Hub
  AI -. optional HTTPS .-> LLM
```

One Node process owns the HTTP API, WebSocket hub, simulator, and AI queue; `composeServer` wires them and is shared by production and e2e tests. MongoDB is the source of truth for replay and restarts. The client fetches the latest 300 balls, then connects with `since` set to its latest seq; the hub streams missed balls before switching to live broadcasts.

The same codebase supports two deployment shapes: a **single service** (Render serves both the built client and the API) or a **split deployment** (Vercel serves the client built with `VITE_API_URL`/`VITE_WS_URL`, Render runs the API/WebSocket server, and `CLIENT_ORIGIN` allow-lists the Vercel origins for CORS and the WebSocket handshake). Requests without an `Origin` header (tests, curl) still work.

### PWA and offline scorecard

- **Manifest & service worker:** `client/public/manifest.webmanifest` (standalone, theme `#020617`, 192/512 PNG icons in `client/public/icons/`) and `client/public/sw.js`, registered from `client/src/main.jsx` only in production builds (`npm run build && npm start`; Vite dev skips SW registration so dev modules are not cached).
- **What the service worker caches:** on install it precaches `/index.html` (and `/`), the hashed `/assets/*` files referenced by it, the manifest, and the icons into `krikbuzz-shell-v1`. Navigations are network-first with the cached shell as the offline fallback; static assets are cache-first with network fallback.
- **What it never caches:** `/api`, `/api/*`, `/ws`, `/ws/*`, non-GET requests, cross-origin requests, and any request carrying an `Authorization` header are passed straight to the network. The API/WebSocket path guard runs before the same-origin check, so API calls are never intercepted or cached on either the client origin or a separate API origin (`VITE_API_URL`/`VITE_WS_URL`). Authenticated responses, chat, predictions, Ask, and admin calls are never stored by the service worker.
- **Last scorecard snapshot:** `client/src/lib/offlineSnapshot.js` stores only the public `snapshot` and `scorecard` returned by `/api/matches` (or in WebSocket `ball` events) in `localStorage` under `krikbuzz_offline_scorecard_v1:<matchId>` together with the cache timestamp. No token, user, prediction, chat, or other user-specific data is saved.
- **Offline behaviour:** when the app shell opens offline (or the initial match fetch fails), the cached scorecard opens automatically on the Scorecard tab with a visible **stale** banner and the last-updated local date/time (`Stale offline scorecard` / `Offline — showing last saved scorecard (stale)`). When live data is fetched again, or a WebSocket ball arrives, or the browser fires `online`, the stale marker clears, the match refreshes, and the existing WebSocket reconnect loop resumes live updates. A browser `offline` event marks the on-screen snapshot stale immediately.
- **Verification:** build and start the single service with `npm run build && npm start`, load the app in Chrome, wait for a ball/scorecard, then switch DevTools Network to Offline and reload. The app shell and last scorecard should render with the stale timestamp, while Cache Storage contains only shell/static entries (no `/api/*`). Returning online resumes live updates.

### LLM behaviour (Groq / OpenAI-compatible / Gemini)

- One adapter (`server/src/ai/llmAdapter.js`). `LLM_PROVIDER=groq` uses `https://api.groq.com/openai/v1/chat/completions`; `openai` uses OpenAI; any other provider needs `LLM_BASE_URL` (base URL or full `/chat/completions` URL; a missing suffix is appended). `gemini` uses the Google Generative Language API.
- Reasoning models (`gpt-oss`, o-series, qwen3, deepseek-r1, ...) are sent `max_completion_tokens` (default 300) and `reasoning_effort=low` (override with `LLM_REASONING_EFFORT=low|medium|high`). Without this, reasoning tokens can consume the whole cap and leave `content` empty with `finish_reason=length`.
- Failures are logged with status and reason only — never the key, URL, or prompt, e.g. `[llm] request failed provider=groq model=openai/gpt-oss-20b status=401 reason=Invalid API Key code=invalid_api_key`, `status=timeout reason=exceeded 1500ms`, or `empty response ... status=200 reason=empty_content finish_reason=length reasoning_tokens=...`. HTTP errors, network errors, timeouts, invalid JSON, empty/truncated output, throttle/deferral, guardrail rejections, and moderation fallbacks are all logged.
- **Priority and shared request budget:** priority order is **moderation > ask > summary > commentary**. One sliding 60 s window per adapter/API key caps the primary provider at **10 requests/min total**, with **commentary capped at 5 calls/min**; the remaining 5 are reserved for moderation, Ask, and innings summaries. Commentary is lowest priority: it waits briefly for any in-flight moderation/Ask/summary call (never delaying them) and never consumes the reserved slots.
- **Commentary batching and cadence:** live balls broadcast immediately without waiting for the LLM. While a WebSocket viewer is connected, pending balls are batched into **one LLM call every `LLM_COMMENTARY_INTERVAL_MS`** (default 12000 ms, max 2048 completion tokens) that returns a JSON object keyed by ball `seq` (`{"101":"...","102":"..."}`). Each line is guard-railed against **that ball's own data only** (length + allowed numbers), and each ball independently keeps its template line if it is missing, invalid, or fails the guardrail. Ball commentary is stored and broadcast via a later `commentary` WS event; the client updates that ball in place. With zero WS viewers, balls immediately use their template (`reason=no_viewers`) and no LLM call is made.
- **Daily commentary cap (provider-aware, env-driven):** the default cap is derived from the current provider's real daily request limit so commentary cannot consume the quota needed for moderation, Ask, and innings summaries. `LLM_DAILY_REQUEST_LIMIT` overrides the provider preset (`groq=100`, `gemini=200`, `openai=1000`, unknown/fallback=100); when `LLM_DAILY_COMMENTARY_CAP` is blank, the cap is 30% of that limit, rounded down (Groq **30/day**, Gemini **60/day**; a custom 50/day limit gives 15/day). Set `LLM_DAILY_COMMENTARY_CAP` to override directly. At the default 12000 ms batch interval, one call every 12 s means **30 calls = ~6 minutes** of continuous AI commentary per UTC day on Groq (**60 calls = ~12 minutes** on Gemini). Startup logs `[llm] commentary budget provider=... providerDailyLimit=... cap=... capSource=... intervalMs=... estimatedMinutes=...`, and `adapter.getStats().dailyCommentary` exposes the same fields. While the cap is reached, balls immediately use templates (`reason=daily_commentary_cap retryAfterMs=...`) and commentary AI calls resume automatically after UTC midnight. The counter is in-process and resets on restart or at UTC midnight.
- **429 handling, retry delays, and resumption:** on HTTP 429 the adapter reads the retry delay from `Retry-After` (seconds or HTTP date), `error.retry_after`, Gemini `RetryInfo.retryDelay`, or Groq/Gemini messages such as `try again in 6.3s`, `1m2.4s`, `420ms`, or `Please retry in 34.5s`. A **daily-limit** 429 (requests/tokens per day, `RPD`/`TPD`) stops **all** calls to that provider until its retry-after (falling back to the next UTC midnight if no delay is given), logs `daily limit ... dailyLimit=true`, and resumes automatically once the delay passes. While the queue is cooling down, new balls immediately get templates (`reason=rate_limited retryAfterMs=...`); the next batch after the delay resumes AI commentary and logs `[commentary] backoff active retryAfterMs=...`.
- **Optional fallback provider (used on 429):** configure `LLM_FALLBACK_PROVIDER` (e.g. `gemini`), `LLM_FALLBACK_API_KEY`, `LLM_FALLBACK_MODEL`, optional `LLM_FALLBACK_BASE_URL` (for another OpenAI-compatible provider), and `LLM_FALLBACK_REASONING_EFFORT`. The fallback is tried only when the primary returns HTTP 429; while the primary is cooling down, requests go straight to the fallback. If both are rate limited, the shared cooldown uses the earlier recovery time. Logs show `fallback attempt`, `fallback succeeded`, and `primary cooling ... usingFallback=...`, and both keys are always redacted.
- Every ball logs one `[commentary]` trace line with `seq`, `viewers`, `source`, and the exact fallback reason — e.g. `seq=917 viewers=0 source=template reason=no_viewers`, `seq=918 viewers=1 source=template reason=http status=429 retryAfterMs=...`, `reason=rate_limited retryAfterMs=...`, `reason=daily_commentary_cap retryAfterMs=...`, `reason=timeout`, `reason=empty_content finish_reason=length`, `reason=number_guardrail found=[...] allowed=[...]`, `reason=request_budget retryAfterMs=...`, `reason=missing_in_batch`, `reason=invalid_batch_json`, or `seq=919 viewers=1 source=ai latencyMs=412`. Each batch also logs a summary line `[commentary] batch balls=5 seqs=... ai=5 template=0 latencyMs=...`. **Watch the server UI/WebSocket (or connect a WS client to `/ws?matchId=demo`) when testing commentary: with zero WS viewers commentary intentionally uses the template** (spec: "Template fallback on ... no viewers"), so REST/DB-only checks will always show `source=template` and log `reason=no_viewers`.
- Moderation keeps the spec's 1.5 s timeout (and falls back to the local list on any LLM failure/timeout/invalid verdict). Commentary uses a 10 s batch timeout, waits briefly for an in-flight high-priority call (template only if the remaining timeout budget is exhausted), and all fallbacks remain in place. On a 429 during an innings summary the template is stored immediately and the summary is retried **once** after the retry delay; a successful retry replaces the template in DB and on clients.

### Reliability fixes

- MongoDB connections now fail fast (`MONGODB_SERVER_SELECTION_TIMEOUT_MS`, default 8000ms) with a redacted, actionable error instead of hanging. `server/src/index.js` logs connection progress and exits non-zero on failure.
- Boot reconciliation re-runs idempotent over-scoring / innings-voiding hooks for the current cycle so predictions finished just before a crash still settle, without duplicating stored summaries.
- Client loads only the latest 300 balls: the initial HTTP request uses `since = max(0, latestSeq - 300)` (so it never requests `since=0` once history exceeds 300), then connects with `since = latestSeq`, reconnects/gap-fetches from the last seen seq, de-duplicates, and bounds DOM growth. Covered by `server/tests/clientSince.test.js`.
- Prediction window broadcasts are deduplicated; `GET /matches/:id/summaries` exposes stored summaries.
- `.env.example` contains placeholders only (no real credentials). **The previously committed Atlas password and Groq API key must be rotated.**

## Local Development

```bash
cp .env.example .env
# .env defaults to local MongoDB at mongodb://127.0.0.1:27017/krikbuzz.
# Set JWT_SECRET (min 16 chars); ADMIN_EMAIL/ADMIN_PASSWORD seed the admin user.
npm install
npm test
npm run build
```

Tests use a local MongoDB at `127.0.0.1:27017/krikbuzz_test` when one is running (fast, offline), otherwise fall back to `mongodb-memory-server` (downloads a binary on first run). Set `MONGODB_TEST_URI` to force a specific dedicated test database.

Run server and client separately in dev (Vite proxies `/api` and `/ws` to `http://localhost:4000`):

```bash
npm run dev:server
npm run dev:client
```

To run the client and server on **different origins** locally (the split-deployment setup), create `client/.env` from `client/.env.example` with the backend origin (and set `CLIENT_ORIGIN` in the root `.env` to the client origin, comma-separated if you use several):

```dotenv
# client/.env (build-time values; restart/reload Vite after changing them)
VITE_API_URL=http://localhost:4000
VITE_WS_URL=ws://localhost:4000
```

```dotenv
# root .env
CLIENT_ORIGIN=http://localhost:5173,http://localhost:4173
```

Then `npm run dev:client` (or `npm run preview --workspace=client`) sends every REST fetch to `VITE_API_URL` and every WebSocket connection to `VITE_WS_URL`; when either variable is unset, the client uses its own origin. `CLIENT_ORIGIN` is applied to both CORS and the WebSocket origin check. A legacy `CORS_ORIGIN` variable is still accepted as a fallback.

Run the production builds locally:

```bash
npm run build          # server syntax check + client Vite build
npm start              # single service on http://localhost:4000 (or $PORT)
```

`npm run build:client` and `npm run build:server` run the two build steps individually. The server keeps serving `client/dist` (with SPA fallback excluding `/api` and `/ws`), so the Render URL also works on its own without Vercel.

## Admin Test Login

The admin account is seeded idempotently at server startup from `.env`:

- `ADMIN_EMAIL` and `ADMIN_PASSWORD` — both must be set to seed; optional in dev/test, set them in production.
- `ADMIN_NAME` — optional display name, defaults to `Admin`.

If the email already exists, `seedAdmin` promotes it to `admin` and updates its password to match `ADMIN_PASSWORD`. Use a disposable local test password; this README uses placeholders only and `.env` must never be committed.

1. Add to `.env` (replace placeholders with your own test values):

   ```dotenv
   ADMIN_EMAIL=admin@example.test
   ADMIN_PASSWORD=use-a-long-disposable-test-password
   ADMIN_NAME=Admin
   ```

2. Start the server (`npm start`, or `npm run dev:server`). Startup logs `[auth] Admin account created` or `[auth] Admin account verified` with the email (never the password).

3. Log in to get a JWT (the same credentials also work in the in-app sign-in dialog):

   ```bash
   curl -s -X POST http://localhost:4000/api/auth/login \
     -H "Content-Type: application/json" \
     -d '{"email":"admin@example.test","password":"use-a-long-disposable-test-password"}'
   ```

   Response shape: `{ "token": "...", "user": { "id": "...", "email": "admin@example.test", "name": "Admin", "role": "admin" } }`.

4. Use the returned token for admin-only routes, for example to simulate one ball:

   ```bash
   TOKEN="<token from login>"
   curl -s -X POST http://localhost:4000/api/matches/demo/simulate \
     -H "Authorization: Bearer $TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"action":"ball"}'
   ```

## Load Test

`scripts/loadtest.js` opens WebSocket clients (50 by default), drops 30% mid-run and reconnects them with `?since=<lastSeq>`, verifies no missed/duplicate/out-of-order balls, and reports latency.

- **Live latency only:** only `ball` broadcasts carrying the server-generated `sentAt` timestamp contribute to live p50/p95/max (server send → client receive).
- **Replay reported separately:** balls replayed from MongoDB carry `createdAt` but no `sentAt`; their counts and ages are reported separately and excluded from live latency.
- **Minimum duration:** runs shorter than 180 s are clamped to 180 s. `LOADTEST_ALLOW_SHORT=1` exists only for quick local smoke checks.

```bash
# Against a running server (example: local port 4100)
node scripts/loadtest.js ws://127.0.0.1:4100/ws?matchId=demo 185 50

# Against a live deployment
node scripts/loadtest.js wss://<your-app>.onrender.com/ws?matchId=demo 185 50
```

### Measured load-test result (local loopback, 185 s ≥ 3 minutes)

Environment: Windows, Node 22.17.1, local MongoDB, single local server on `127.0.0.1:4100`, simulator interval 2.5 s, template commentary (LLM disabled), 50 clients, 15 planned disconnects/reconnects. Command: `node scripts/loadtest.js ws://127.0.0.1:4100/ws?matchId=demo 185 50`.

```text
--- Load Test Report ---
Duration:          185s
Clients:           50
Reconnects:        15
Unique balls:      73 (live seqs: 73, replay-only seqs: 0)
Live messages:     3627 (measured for latency)
Replay messages:   23 (excluded from live latency)
Missed:            0
Duplicates:        0
Out-of-order:      0
Errors:            0
Live latency p50:  1 ms
Live latency p95:  3 ms
Live latency max:  6 ms
Replay age p50:    2075 ms (createdAt -> delivery, informational)
Replay age p95:    4180 ms
Replay age max:    4210 ms
```

The 23 replay deliveries were reconnects catching up from MongoDB and were excluded from live latency. Replay age is informational (ball creation → delivery, which includes the reconnect gap), not live delivery latency. These are loopback numbers, not a WAN measurement; run the same command against the deployed URL for production-path evidence.

## What Breaks First at 100k Fans

The current deployment is a single Node process on a single instance. At 100k concurrent fans, the first hard failure is the **WebSocket tier and its host's connection/memory limits**, not the scoring engine or MongoDB.

1. **Open connections and memory:** one process holds 100k `ws` sockets, each with a Node socket object, parser buffer, heartbeat state, room membership and closure state, plus kernel buffers. Heap, file descriptors, and load-balancer/proxy connection caps can be exhausted long before 100k; the Render instance size and proxy limits are the first wall.
2. **Event-loop fan-out:** `broadcast()` serializes once (good) but then loops over every client in the room per event. A ball every 2.5 s carries the full `snapshot` and `scorecard`; at 100k viewers that is ~40k sends/s steady state, plus commentary, prediction-window, leaderboard, summary, and chat broadcasts. Slow consumers hit the 1 MiB `maxBufferedAmount` cutoff and get terminated, creating reconnect churn.
3. **Mass-reconnect replay storm:** if the process or network drops, 100k clients reconnect with `?since=<lastSeq>`. The hub starts a MongoDB replay stream per client (`getBallsAfter` cursor), so a reconnect burst triggers up to 100k concurrent queries and per-client re-serialization of missed balls. Mongoose's default connection pool (100) and MongoDB saturate; per-client replay buffers cap at 500 messages or are closed with 1013, and those clients reconnect again, amplifying the storm.
4. **MongoDB in steady state is not first:** the simulator writes one ball every 2.5 s for the single demo match (plus occasional chat, prediction, and summary writes), which is small. MongoDB becomes the bottleneck during replay bursts or as chat/prediction collections grow, not from ball scoring itself.

To scale beyond a single instance: load-balance multiple WebSocket instances with sticky sessions, publish room broadcasts through Redis pub/sub (or equivalent) instead of fanning out from one process, keep exactly one simulator writer behind a renewable lock, move in-process rate limits/presence to a shared store, cap reconnect replay with a snapshot plus a short tail, and serve static/PWA assets from a CDN. That is the Redis-scaling step (Stage 11), intentionally not implemented in this single-instance build.

## API Contract & JSON Wrappers

| Endpoint | Wrapper / Response Shape | Notes |
|---|---|---|
| `GET /api/health` | `{ "status": "ok" }` | Public |
| `POST /api/auth/signup` | `{ "token", "user" }` | Ignores any `role` in body |
| `POST /api/auth/login` | `{ "token", "user" }` | 401 on bad credentials |
| `GET /api/matches` | `{ "matches": [...] }` | Includes `snapshot` and `scorecard` |
| `GET /api/matches/:id` | `{ "match", "snapshot", "scorecard" }` | 404 unknown match |
| `GET /api/matches/:id/balls?since=<seq>` | `{ "balls": [...] }` | Ascending after `seq` |
| `GET /api/matches/:id/summaries` | `{ "summaries": [...] }` | Stored innings summaries |
| `GET /api/matches/:id/predictions/window` | `{ "window": { "cycle", "innings", "over" } }` | Next unstarted over |
| `POST /api/matches/:id/predictions` | `{ "prediction": { ... } }` | Auth; `bucket`: `0-5`, `6-10`, `11+`; 409 if locked/duplicate |
| `GET /api/matches/:id/predictions/me` | `{ "predictions": [...] }` | Auth; user's picks with status/points |
| `GET /api/matches/:id/leaderboard` | `{ "leaderboard": [...] }` | Aggregated scored points |
| `GET /api/matches/:id/chat` | `{ "messages": [...] }` | Recent public messages |
| `POST /api/matches/:id/chat` | `{ "message": { ... } }` | Auth; 422 blocked, 429 rate limited |
| `POST /api/matches/:id/ask` | `{ "answer": "..." }` | Auth; grounded in live state |
| `POST /api/matches/:id/simulate` | `{ "action": "ball", "ball": {...}, "snapshot": {...}, "scorecard": {...} }` or `{ "action": "restart", "snapshot": {...}, "scorecard": {...} }` | Admin only; request body `{ "action": "ball" \| "restart" }` (defaults to `ball`) |
| `WS /ws?matchId=&since=` | `ball`, `commentary`, `prediction_window`, `leaderboard`, `summary`, `chat` events | Replay then live |

## Assumptions & Trade-offs

- **MongoDB is required** for auth and persistence. The simulator boots from the `Match`/`Ball` collections; `seq` is globally monotonic per match.
- **LLM env vars are optional:** When `LLM_PROVIDER`, `LLM_API_KEY`, or `LLM_MODEL` are missing, the server falls back to template commentary, the local abuse list, and keyword intent matching for Ask. Use your own credentials; never commit keys. For Groq, set `LLM_PROVIDER=groq`, `LLM_API_KEY=<new key>`, `LLM_MODEL=openai/gpt-oss-20b` (leave `LLM_REASONING_EFFORT` blank for the `low` default). Leave `LLM_DAILY_COMMENTARY_CAP` blank to derive it from the provider's daily request limit (Groq free tier: 100 requests/day → 30 commentary calls/day ≈ 6 minutes of AI commentary at the default 12 s batch interval); set `LLM_DAILY_REQUEST_LIMIT` if your account/model has a different real limit.
- **Single simulator writer:** run one server process per MongoDB database. Two processes simulating the same `demo` match will race on the unique `{matchId, seq}` index; the single-service deploy model assumes one writer.
- **Single-service deployment:** Express 4 serves the compiled Vite bundle (`client/dist`) with an SPA fallback excluding `/api` and `/ws`. Native `ws` shares the same Node `http.Server`. With no `VITE_*` variables the client uses its own origin, so the Render URL works standalone.
- **Split deployment (Vercel + Render):** Vercel builds `client/` (`client/vercel.json` rewrites SPA routes to `/index.html`) and bakes `VITE_API_URL`/`VITE_WS_URL` into the bundle at build time; Render runs the API/WebSocket service with `CLIENT_ORIGIN` set to the Vercel origin(s). `apiFetch` prefixes every request with `VITE_API_URL`, `buildWsUrl` uses `VITE_WS_URL` (falling back to same origin when unset), and the service worker never caches API traffic on either origin. Rebuild/redeploy the Vercel project after changing its environment variables.
- **Rate limits are in-process** (auth and chat). For multi-instance deployments, move them to a shared store.
- **Client state is bounded:** the feed keeps the latest 300 balls; chat keeps the latest 100 messages. Full history remains available from the API.
- **Offline is intentionally scorecard-only:** the last cached scorecard/snapshot is shown stale with its cache time; predictions, chat, Ask, and admin actions require the network and are not cached. The service worker is registered only in production builds, and its cache name (`krikbuzz-shell-v1`) can be bumped when precache behaviour changes.
- **`mongodb-memory-server` is a `devDependency`:** Production installs (`npm install --omit=dev`) will not download a local MongoDB binary.
- **Region alignment:** Both Render and MongoDB Atlas should be provisioned in Singapore (preferred on Render) or Mumbai (Atlas nearest option) to minimize database round-trip latency.
- **Auth env vars:** `ADMIN_EMAIL` / `ADMIN_PASSWORD` are optional in dev/test and should be set in production. If the admin user exists, `seedAdmin` promotes the role and updates the password to match `ADMIN_PASSWORD`.

## Deploy Steps (Render + Vercel + MongoDB Atlas)

### 1. MongoDB Atlas (Database)
1. Create a free M0 (or dedicated) cluster in **MongoDB Atlas**.
2. Choose region **AWS / Singapore (`ap-southeast-1`)** (or **Mumbai `ap-south-1`**). Prefer matching Render's region.
3. Under **Database Access**, create a database user with read/write permissions and copy the password.
4. Under **Network Access**, allow connections from your Render service (for quick competition setup, `0.0.0.0/0` — restrict to Render egress IPs if available on your plan).
5. Copy the **Drivers** connection string (`mongodb+srv://...`) and include a database name, e.g. `/krikbuzz`.

### 2. Render (Backend API + WebSocket + optional single-service client)
1. Push this repo to GitHub/GitLab (make sure `.env` is not committed; only `.env.example` files belong in git).
2. In Render, click **New → Web Service** and connect the repository.
3. Configure the service:
   - **Region:** **Singapore** (matches Atlas `ap-southeast-1`).
   - **Runtime:** Node (Node 22.13+ via `engines` in `package.json`; Render also reads `.node-version` if needed).
   - **Root Directory:** *(leave blank — repo root)*
   - **Build Command:** `npm install && npm run build` (checks server syntax and builds `client/dist`, so the Render URL also works standalone)
   - **Start Command:** `npm start`
   - **Health Check Path:** `/api/health`
   - **Instance Type:** Starter or higher recommended for always-on WebSockets + simulator (avoid free tier sleeping if live continuity is required during grading).
4. Add **Environment Variables** in Render:
   - `NODE_ENV` = `production`
   - `MONGODB_URI` = `<your Atlas mongodb+srv://... string including /krikbuzz>`
   - `MONGODB_SERVER_SELECTION_TIMEOUT_MS` = `8000`
   - `JWT_SECRET` = `<random string, 32+ chars>`
   - `JWT_EXPIRES_IN` = `7d`
   - `ADMIN_EMAIL` = `<admin email>`
   - `ADMIN_PASSWORD` = `<strong admin password>`
   - `ADMIN_NAME` = `Admin`
   - `CLIENT_ORIGIN` = `https://<your-project>.vercel.app,http://localhost:5173` — comma-separated allowed browser origins. Add every Vercel production/preview origin you use. Applied to CORS and the WebSocket origin check; requests without an `Origin` header (tests, curl) still work. Leave blank only for a single-service deployment.
   - `LLM_PROVIDER` = `<optional provider name>`
   - `LLM_API_KEY` = `<optional API key>`
   - `LLM_MODEL` = `<optional model name>`
   - `LLM_BASE_URL` = `<optional OpenAI-compatible base URL>`
   - `LLM_REASONING_EFFORT` = `<optional low | medium | high>`
   - `LLM_COMMENTARY_INTERVAL_MS` = `<optional commentary batch interval, default 12000>`
   - `LLM_DAILY_REQUEST_LIMIT` = `<optional provider requests/day override; blank uses groq=100, gemini=200, openai=1000>`
   - `LLM_DAILY_COMMENTARY_CAP` = `<optional commentary calls per UTC day; blank derives 30% of the request limit (Groq 30 = ~6 min, Gemini 60 = ~12 min at the default 12 s interval)>`
   - `LLM_FALLBACK_PROVIDER` = `<optional e.g. gemini; used only on primary 429>`
   - `LLM_FALLBACK_API_KEY` = `<optional fallback API key>`
   - `LLM_FALLBACK_MODEL` = `<optional fallback model, e.g. gemini-2.0-flash>`
   - `LLM_FALLBACK_BASE_URL` = `<optional OpenAI-compatible fallback base URL>`
   - `LLM_FALLBACK_REASONING_EFFORT` = `<optional low | medium | high>`
   *(Do not set `PORT` manually; Render injects `PORT` and the server listens on `process.env.PORT` via the validated env, bound to `0.0.0.0`.)*
5. Click **Create Web Service** and wait for the deploy to finish.

### 3. Vercel (Frontend)
1. In Vercel, click **Add New → Project** and import the same repository.
2. Configure the project:
   - **Root Directory:** `client`
   - **Framework Preset:** Vite
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
   - **Install Command:** `npm install` (or leave default)
3. Add **Environment Variables** for Production (and Preview if you use preview URLs):
   - `VITE_API_URL` = `https://<your-service>.onrender.com` (backend origin; no trailing slash)
   - `VITE_WS_URL` = `wss://<your-service>.onrender.com` (backend WebSocket origin; `/ws` is appended automatically, or set `wss://<your-service>.onrender.com/ws` explicitly)
   - These are build-time Vite variables: redeploy after changing them.
4. Deploy. `client/vercel.json` rewrites non-file SPA routes to `/index.html`. The client sends every REST request to `VITE_API_URL` and the WebSocket to `VITE_WS_URL`; when either is unset it falls back to the page's own origin. The service worker skips `/api*` and `/ws*` before any origin check and never caches API calls on either origin.
5. Add the deployed Vercel domain(s) to Render's `CLIENT_ORIGIN` (comma-separated) and let Render redeploy. If you use Vercel preview deployments, add each preview origin or use a stable production alias.

### 4. Verify Deployment
1. Open `https://<your-service>.onrender.com/api/health` → expect `{"status":"ok"}`.
2. Open `https://<your-service>.onrender.com/` → expect the Krikbuzz Live page (the Render service still serves the built client on its own).
3. Open `https://<your-project>.vercel.app/` → expect the Krikbuzz Live page; verify login, live feed updates, reconnect after toggling network/offline, and chat. Browser DevTools should show REST calls to `https://<your-service>.onrender.com/api/...` and the WebSocket to `wss://<your-service>.onrender.com/ws?...`, with CORS `Access-Control-Allow-Origin` set to the Vercel origin.
4. Check Render **Logs** for `[db] Connected to MongoDB` and `[server] Listening on http://0.0.0.0:...` (the injected `PORT`).
5. To check the local split deployment: set `client/.env` to `VITE_API_URL=http://localhost:4100` and `VITE_WS_URL=ws://localhost:4100`, set Render/root `.env` `CLIENT_ORIGIN=http://localhost:4173`, run the backend with `PORT=4100 npm start`, and run `npm run preview --workspace=client -- --port 4173`. Verify login, live feed, reconnect, and chat against the two different ports.
