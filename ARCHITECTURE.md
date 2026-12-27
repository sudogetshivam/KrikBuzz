# Krikbuzz Live — Architecture

Krikbuzz Live is a mobile-first live cricket match centre built with the MERN stack (JavaScript ESM): **MongoDB**, **Express**, **React 19**, and **Node.js**, with native **WebSockets (`ws`)** and **Vite 6 + Tailwind CSS v4** on the client.

The same codebase supports two deployment shapes:

- **Single service** — one Node process on Render serves the built client and the API/WebSocket endpoint.
- **Split deployment** — Vercel serves the static React client, Render runs the API/WebSocket/simulator service, and `CLIENT_ORIGIN` allow-lists the browser origins.

---

## 1. High-level architecture

```mermaid
flowchart LR
    subgraph Browser["Browser (PWA)"]
        UI["React UI<br/>Live · Scorecard · Predict · Chat · Ask"]
        SW["Service Worker<br/>public/sw.js"]
        LS["localStorage<br/>JWT session + offline scorecard"]
        API["apiFetch<br/>VITE_API_URL or same origin"]
        WSC["useMatchSocket<br/>VITE_WS_URL or same origin"]
        UI --- API
        UI --- WSC
        UI --- LS
        SW -. caches shell/static only .- UI
    end

    subgraph Node["Node.js service (Render / local)"]
        HTTP["Express app<br/>REST API + static client/dist"]
        WS["WebSocket hub (/ws)<br/>rooms · replay · heartbeat"]
        COMPOSE["composeServer()<br/>single composition root"]
        SIM["Match simulator<br/>1 ball / 2.5 s"]
        ENGINE["Pure scoring engine<br/>applyBall()"]
        PRED["Prediction service"]
        CHAT["Chat + two-layer moderation"]
        AI["AI subsystem<br/>LLM adapter · budgets · guardrails"]
        HTTP --- COMPOSE
        WS --- COMPOSE
        COMPOSE --- SIM
        SIM --- ENGINE
        COMPOSE --- PRED
        COMPOSE --- CHAT
        COMPOSE --- AI
    end

    subgraph Data["MongoDB Atlas / local MongoDB"]
        DB[("users · matches · balls<br/>predictions · chats · summaries")]
    end

    subgraph LLM["LLM provider (optional)"]
        GROQ["Groq / Gemini / OpenAI-compatible"]
    end

    API -->|"HTTPS REST /api/*"| HTTP
    WSC <-->|"WSS /ws?matchId=demo&since=N"| WS
    COMPOSE --> DB
    AI -. optional .-> GROQ
```

### Deployment topologies

```text
SPLIT DEPLOYMENT

  Browser ──HTTPS──▶ Vercel (client/dist, SPA rewrite)
     │
     └──CORS / WSS──▶ Render (Express API + /ws hub + simulator)
                            │
                            └──▶ MongoDB Atlas

  CLIENT_ORIGIN = https://<render>.onrender.com,https://<vercel-app>.vercel.app
```

```text
SINGLE-SERVICE DEPLOYMENT

  Browser ──HTTPS/WSS──▶ Render (Express + static client/dist + /ws hub)
                               │
                               └──▶ MongoDB Atlas

  No VITE_* variables needed; the client uses its own origin.
```

---

## 2. Runtime composition

`server/src/index.js` is the process entry point. `server/src/compose.js` is the **single composition root** shared by production and end-to-end tests.

Startup sequence (`server/src/index.js`):

1. Load `.env` and validate environment variables with Zod (`server/src/config/env.js`).
2. Connect to MongoDB with a fail-fast server-selection timeout.
3. Seed/verify the admin account from `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
4. Build the server with `composeServer({ env, clientDistPath })`:
   - create the match simulator and rebuild match state from stored balls
   - create the WebSocket hub and wire broadcasts
   - create prediction, chat, commentary, and summary services
   - create the Express app with all routers and static-client serving
5. Start listening on `0.0.0.0:$PORT`.
6. On `SIGINT`/`SIGTERM`, close the hub/server and disconnect MongoDB.

### Backend module map

| Path | Responsibility |
|---|---|
| `server/src/index.js` | Process bootstrap, DB connect, admin seed, listen, graceful shutdown |
| `server/src/compose.js` | Composition root wiring simulator, hub, predictions, chat, AI, HTTP |
| `server/src/app.js` | Express app, Helmet, CORS, JSON parsing, routes, SPA fallback, errors |
| `server/src/config/env.js` | Zod env validation and derived settings |
| `server/src/config/origins.js` | `CLIENT_ORIGIN` parsing/normalization and origin allow-list checks |
| `server/src/engine/scoring.js` | Pure cricket scoring engine (`applyBall`) |
| `server/src/engine/simulator.js` | Cricket state machine, ball writer, replay rebuild, match loop |
| `server/src/engine/generator.js` | Random ball/outcome generation |
| `server/src/engine/teams.js` | Demo teams and squads |
| `server/src/ws/hub.js` | Native `ws` hub: rooms, replay buffering, heartbeat, backpressure |
| `server/src/predictions/logic.js` | Prediction windows, bucket scoring, void rules |
| `server/src/predictions/service.js` | Prediction persistence and leaderboard/broadcast logic |
| `server/src/chat/moderation.js` | Local abuse list + optional LLM moderation |
| `server/src/ai/llmAdapter.js` | Provider abstraction, priority scheduling, quotas, cooldowns, fallback |
| `server/src/ai/requestBudget.js` | Provider daily limits, commentary caps, UTC-day accounting |
| `server/src/ai/commentary.js` | Batched ball commentary generation and template fallbacks |
| `server/src/ai/summary.js` | Innings highlights, summary generation, number guardrails |
| `server/src/ai/ask.js` | Grounded question answering over live match state |
| `server/src/ai/guardrails.js` | Allowed intents and output validation schemas |
| `server/src/routes/*.js` | Auth, matches, predictions, chat, and Ask REST routers |
| `server/src/middleware/auth.js` | JWT signing/verification and role guards |
| `server/src/middleware/rateLimit.js` | In-memory IP/user rate limiting |
| `server/src/models/*.js` | Mongoose schemas (`User`, `Match`, `Ball`, `Prediction`, `Chat`, `Summary`) |
| `scripts/loadtest.js` | WebSocket load/reconnect harness |

---

## 3. Data model (MongoDB)

| Collection | Key fields | Important indexes / invariants |
|---|---|---|
| `users` | `email` (unique), `passwordHash`, `name`, `role: fan \| admin` | Bcrypt password hashes; signup always creates `fan`; admin seeded at boot |
| `matches` | `_id` (match id), `teams`, `cycle`, `status` | Demo match is rebuilt from balls on every boot; `cycle` increments when a match loops |
| `balls` | `matchId`, `seq`, `cycle`, `innings`, `over`, `ball`, players, runs, extras, wicket, `commentary` | Unique `{matchId, seq}`; `seq` is globally monotonic per match and never resets across innings, cycles, or restarts |
| `predictions` | `matchId`, `cycle`, `innings`, `over`, `userId`, `bucket`, `status`, `points` | Unique `{matchId, cycle, innings, over, userId}` prevents duplicate picks; statuses `open \| scored \| void` |
| `chats` | `matchId`, `userId`, `userName`, `text`, `createdAt` | `{matchId, createdAt}` index; text max 300 chars |
| `summaries` | `matchId`, `cycle`, `innings`, `text`, `highlights`, `source` | Unique `{matchId, cycle, innings}`; template summary may be replaced by a retried AI summary |

---

## 4. Live match pipeline

```mermaid
sequenceDiagram
    participant Sim as Simulator (2.5 s loop)
    participant Eng as Pure scoring engine
    participant DB as MongoDB
    participant Hub as WebSocket hub
    participant C as Browser client

    Sim->>Eng: generate outcome + applyBall(state)
    Eng-->>Sim: next state + ball event
    Sim->>DB: persist Ball (unique matchId+seq)
    Sim->>Hub: broadcast {type:"ball", seq, snapshot, scorecard, ...}
    Hub-->>C: JSON frame (serialized once per room)
    Sim->>Sim: evaluate prediction window / innings completion
    Note over C,Hub: On reconnect, client sends ?since=<lastSeq>
    C->>Hub: WS /ws?matchId=demo&since=42
    Hub->>DB: stream balls with seq > 42
    Hub-->>C: replay missed balls, then buffered live messages
    Hub-->>C: switch to live mode
```

Key properties:

- **Single writer:** one server process owns the simulator for the demo match. It ticks every `2500 ms`.
- **Pure scoring engine:** `applyBall` is deterministic and side-effect free; the simulator adds I/O, scheduling, and broadcasting.
- **Rebuild on boot:** stored balls are replayed through the engine to restore match state. `seq` continues from the highest stored value.
- **Innings/cycles:** a 20-over innings produces an innings summary; after both innings the match rolls to a new `cycle` without resetting `seq`.
- **Persistence first:** each ball is written to MongoDB before/while it is broadcast, so reconnects and restarts can recover it.

---

## 5. Realtime WebSocket protocol

Endpoint: `GET /ws?matchId=<id>&since=<seq>` (HTTP Upgrade to WebSocket).

### Connection behavior

1. **Origin check** (`verifyClient`): browser `Origin` must be in the `CLIENT_ORIGIN` allow-list. If no allow-list is configured, any origin is accepted. Requests without an `Origin` header (tests, CLI clients) are allowed. Rejected upgrades return **HTTP 403**.
2. **Validation:** missing `matchId`, unknown match, or invalid `since` closes with `1008`.
3. If `since` is provided:
   - socket joins the room in `buffering` mode;
   - stored balls with `seq > since` are streamed in order;
   - buffered live frames are flushed, dropping duplicates with `seq <= lastSentSeq`;
   - socket switches to `live` mode.
4. If `since` is omitted, the socket joins directly in `live` mode.

### Reliability controls

- **Dedupe:** every ball frame carries `seq`; the hub and client drop balls at or below the last seen sequence.
- **Buffering:** live frames arriving during replay are buffered up to `maxBufferSize` (500); overflow closes with `1013` so the client reconnects.
- **Backpressure:** sockets whose `bufferedAmount` exceeds `1 MiB` are terminated.
- **Heartbeat:** server pings every `25 s`; dead sockets are terminated.
- **Payload limit:** max inbound message size `64 KiB`.
- **Serialization:** each broadcast is serialized once and fanned out across the room.
- **Client reconnect:** exponential backoff with jitter; reconnect URL uses the latest `seq` (`since=<lastSeq>`) and never resets to zero.

### Server → client message types

| `type` | Payload | When |
|---|---|---|
| `ball` | ball fields, `seq`, `snapshot`, `scorecard`, `sentAt` (live only) | Every simulated ball (replay balls have `createdAt`, no `sentAt`) |
| `commentary` | `seq`, `text`, `source` (`ai` or `template`) | When AI commentary replaces/enriches a ball |
| `summary` | `summary` object | Innings summary stored, including retry replacement |
| `prediction_window` | `window` object or `null` | Window opens/closes/scored |
| `leaderboard` | `leaderboard` array | Prediction scored or voided |
| `chat` | persisted public `message` | Accepted chat message |

Clients send HTTP POSTs for chat/predictions; no application-level inbound WS messages are required beyond WebSocket control frames.

---

## 6. REST API surface

All JSON; errors are returned as `{ "error": "..." }` (Zod validation errors may include field details).

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/api/health` | — | Health check (`{"status":"ok"}`) |
| `POST` | `/api/auth/signup` | — | Create `fan` account, return JWT + user |
| `POST` | `/api/auth/login` | — | Authenticate, return JWT + user |
| `GET` | `/api/matches` | — | Live match summaries (snapshot + scorecard) |
| `GET` | `/api/matches/:id` | — | Single live match state |
| `GET` | `/api/matches/:id/balls?since=N` | — | Recent/catch-up balls (`since` exclusive) |
| `GET` | `/api/matches/:id/summaries` | — | Stored innings summaries |
| `POST` | `/api/matches/:id/simulate` | Admin | Test/admin hook: `{"action":"ball"\|"restart"}` |
| `GET` | `/api/matches/:id/predictions/window` | — | Current/open prediction window |
| `GET` | `/api/matches/:id/predictions/me` | User | User's picks and results |
| `POST` | `/api/matches/:id/predictions` | User | Make a pick for the open over |
| `GET` | `/api/matches/:id/leaderboard` | — | Leaderboard |
| `GET` | `/api/matches/:id/chat` | — | Recent chat messages |
| `POST` | `/api/matches/:id/chat` | User | Send moderated chat message (rate limited) |
| `POST` | `/api/matches/:id/ask` | User | Grounded natural-language question about the match |

Non-API paths fall back to `client/dist/index.html` when a client build is present, so React SPA routes work on Render as well as on Vercel.

---

## 7. Predictions

- One open prediction window per over: predict the runs conceded in the **next over** into buckets `0-5`, `6-10`, or `11+`.
- Server validates window state, innings/over, and auth; unique index guarantees one pick per user per over.
- Scoring: exact bucket `10`, adjacent bucket `3`, otherwise `0`.
- Idempotent scoring on over completion.
- On simulator restart, unbowled/open windows that can no longer be completed are **voided** rather than left dangling.
- Scoring and voiding broadcast fresh leaderboards and window state over WebSocket.

---

## 8. Chat and moderation

- Auth required; per-user rate limit (5 messages / 10 s) plus 300-character limit.
- Two-layer moderation:
  1. **Layer 1:** local EN/Hindi/Hinglish abuse list — always available.
  2. **Layer 2:** optional LLM classifier with a short timeout; prompt-injection resistant and fails open to Layer 1 behavior on timeout/error/quota exhaustion.
- Persisted message is broadcast to the match room as `{ type: "chat", message }`.

---

## 9. AI subsystem

```text
moderation (highest) → ask → summary → commentary (lowest)
```

- **Providers:** Gemini (`generateContent`) or OpenAI-compatible chat completions (Groq, OpenAI, or custom `LLM_BASE_URL`).
- **Optional:** if `LLM_PROVIDER`, `LLM_API_KEY`, or `LLM_MODEL` are missing, the app runs with template commentary, local moderation, and keyword-based Ask routing.
- **Priority scheduling:** moderation, Ask, and summaries take precedence; commentary only runs when viewers are connected, waits for higher-priority calls, and respects its own batch interval.
- **Budgeting:** per-provider daily request limits, a derived daily commentary cap (default 30% of provider limit, e.g. Groq 100 → 30) and UTC-day accounting; capped commentary falls back to templates.
- **Rate limits / fallback:** HTTP 429 triggers cooldowns; a daily-limit 429 puts that provider on cooldown until `retry-after`. Optional fallback provider (`LLM_FALLBACK_*`) is used only when the primary returns 429.
- **Commentary:** batches balls, generates JSON keyed by `seq`, validates with guardrails/fallbacks, stores commentary on the ball, and broadcasts `commentary`.
- **Innings summaries:** deterministic highlights are computed from state, the LLM writes a summary, numeric claims are checked against computed facts (number guardrail). On empty/failed/rejected output the template summary is stored immediately, with a single delayed retry when rate-limited; a successful retry replaces the stored summary and is broadcast.
- **Ask:** answers only from live match state (scores, players, overs, comparisons) through allowed intents; rejects unsupported or unsafe requests.

---

## 10. Client architecture

### Structure

- `client/src/App.jsx` — top-level state, tabs (`Live`, `Scorecard`, `Predict`, `Chat`, `Ask`), auth modal orchestration, WebSocket event fan-out, summary merging.
- `client/src/hooks/useMatchSocket.js` — match bootstrap, ball pagination, WebSocket lifecycle, replay/catch-up, reconnect backoff, offline cache integration, screen-reader announcements.
- `client/src/hooks/useAuth.js` — login/signup/logout and token persistence.
- `client/src/lib/api.js` — `apiFetch` wrapper; resolves URL through `config.js`, attaches JWT, normalizes errors.
- `client/src/lib/config.js` — `resolveApiUrl` / `resolveWsBaseUrl` from `VITE_API_URL` / `VITE_WS_URL`, fallback to page origin.
- `client/src/lib/wsHelpers.js` — URL builders, sequence dedupe/merge, backoff, catch-up cursor computation.
- `client/src/lib/offlineSnapshot.js` — localStorage snapshot of last scorecard for offline display.
- `client/src/lib/pwa.js` — production-only service worker registration.
- `client/src/components/*` — presentational/UI pieces for scoreboard, feed, scorecard, predictions, chat, Ask, summaries, auth dialog.
- `client/public/sw.js` — offline shell service worker.
- `client/vercel.json` — SPA rewrite for Vercel.

### Client data flow

- On mount, fetches `/api/matches` for snapshot/scorecard, then `/api/matches/:id/balls?since=<cursor>` for the latest 300 balls (never requests `since=0` as history grows).
- Opens WebSocket with `since=<lastSeq>`; merges replayed and live balls by `seq`, keeping at most 300.
- Reconnect uses jittered exponential backoff and `since=<lastSeq>`; a gap fetch catches up via REST if needed.
- Live events update prediction window, leaderboard, chat, and summaries in place.
- Auth token is stored client-side and attached as `Authorization: Bearer <token>` to protected API calls.

### URL resolution (`client/src/lib/config.js`)

| Variable | Effect when set | Effect when unset/blank |
|---|---|---|
| `VITE_API_URL` | Prefixes every relative `apiFetch` path (trailing slash trimmed; accepts origin or path prefix; absolute URLs untouched) | Same origin as the page |
| `VITE_WS_URL` | WebSocket base (`ws://`, `wss://`, `http://`, `https://` accepted; `/ws` appended if missing) | Same origin `/ws` |

These are **Vite build-time variables**; changing them requires rebuilding/redeploying the client.

---

## 11. PWA and offline behavior

- Service worker cache: `krikbuzz-shell-v1`, containing `/`, `/index.html`, hashed `/assets/*`, manifest, and icons.
- Navigation requests: **network-first**, fall back to cached shell when offline.
- Static shell assets: **cache-first**, with cache refresh on new builds; old caches are deleted on activate.
- **Never intercepted/cached:** `/api*`, `/ws*`, non-GET requests, any request with an `Authorization` header, and any cross-origin request. The API/WS guard runs **before** the same-origin check so split-origin API traffic is always network-only.
- Last snapshot/scorecard is additionally stored in `localStorage` for an offline/stale scorecard view when the network is unavailable.

---

## 12. Security model

- **Passwords:** bcrypt hashed; never returned in API responses.
- **JWT:** signed with `JWT_SECRET` (Zod enforces minimum 16 chars; use 32+ random), default expiry `7d`. Tokens carry user id/role; middleware verifies signature and loads the user.
- **Roles:** `fan` and `admin`; admin-only routes use `requireAuth` + `requireRole('admin')`. Signup always creates `fan`; never trusts client-supplied role.
- **Input validation:** Zod schemas on env and request bodies; JSON body limit `100 KiB`.
- **Rate limiting:** per-IP auth limiter; per-user chat limit (5 / 10 s); in-memory (single-instance assumption).
- **Headers:** Helmet enabled; `Cross-Origin-Resource-Policy: cross-origin` allows the split Vercel frontend to read API responses while CORS still gates browser access. `x-powered-by` disabled.
- **CORS + WebSocket origin allow-list:** `CLIENT_ORIGIN` (comma-separated) is preferred; legacy `CORS_ORIGIN` is accepted as fallback.
  - Empty allow-list → all origins allowed (single-service convenience).
  - Configured allow-list → listed origins receive CORS headers / WS upgrades; unlisted browser origins receive no CORS headers and WS handshakes get `403`.
  - Requests without an `Origin` header always work.
- **Secrets:** real `.env` files are gitignored; `.env.example` and `client/.env.example` contain placeholders only. Production secrets live in Render/Vercel environment variables.

---

## 13. Deployment configuration

### Render (backend, or single service)

| Setting | Value |
|---|---|
| Root Directory | *(repo root)* |
| Build Command | `npm install && npm run build` (server syntax check + client Vite build) |
| Start Command | `npm start` |
| Health Check | `/api/health` |
| Node | `>=22.13.0` (engine); `NODE_VERSION=22.17.1` if pinned |
| Port | Use Render-injected `PORT`; server listens on `0.0.0.0` |

Key environment variables: `NODE_ENV`, `MONGODB_URI`, `MONGODB_SERVER_SELECTION_TIMEOUT_MS`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME`, `CLIENT_ORIGIN`, and optional `LLM_*` provider/fallback/budget settings.

### Vercel (frontend, split deployment)

| Setting | Value |
|---|---|
| Root Directory | `client` |
| Framework | Vite |
| Build Command | `npm run build` |
| Output Directory | `dist` |
| Env vars (Production + Preview) | `VITE_API_URL=https://<render-service>.onrender.com`, `VITE_WS_URL=wss://<render-service>.onrender.com` |

`client/vercel.json` rewrites non-file routes to `/index.html`. Add every Vercel origin that opens the app to Render's `CLIENT_ORIGIN`, including the Render URL itself if the Render-hosted client should also work standalone.

### Operational constraints

- **Run exactly one backend instance** per MongoDB database. Multiple simulator writers would race on the unique `{matchId, seq}` index and duplicate broadcasts.
- **Avoid free-tier spin-down** when live continuity matters; sleeping stops the simulator/WebSocket hub and drops clients (they reconnect and replay via `since` when it wakes).
- `npm run build` checks server ESM syntax and builds `client/dist`; `npm run test` runs the Vitest suite.

---

## 14. Testing and verification

- `server/tests/` — Vitest suites covering auth/roles/rate limits, engine scoring, WebSocket replay/origin checks, predictions, chat moderation, AI guardrails/budgets/adapters, PWA/service worker contract, split-deployment config/CORS, client hooks/UI (jsdom), and an end-to-end `composeServer` contract test.
- `scripts/loadtest.js` — multi-client WebSocket load test with disconnects/reconnects; reports missed/duplicate/out-of-order counts and live latency (replay latency excluded).
- Local split verification is done with backend on one port and built client/preview on another, using `CLIENT_ORIGIN` and `VITE_API_URL`/`VITE_WS_URL`, exercising login, live feed, chat, reconnect, and service-worker caching.

---

## 15. Known limits and scale path

The current design targets a **single Node instance**:

- WebSocket fan-out and room state are in-process.
- Rate limits and AI budgets are in-memory per process.
- Reconnect bursts create one MongoDB replay query per client.
- One simulator writer owns each match.

To scale beyond one instance: sticky-session load balancing or stateless WS gateways with Redis pub/sub for room broadcasts, exactly one simulator writer behind a lock, shared rate-limit/budget stores, snapshot+tail replay instead of unbounded per-client replay, and CDN-served static/PWA assets.
