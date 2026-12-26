# Krikbuzz Live

A mobile-first live cricket match centre built with the MERN stack (JavaScript ESM), native WebSockets (`ws`), React, Vite, and Tailwind CSS.

## Current Stage: Stage 0 (Scaffold)

- Workspaces: `server/` and `client/`
- Startup environment validation (`zod`) in [env.js](server/src/config/env.js)
- `GET /api/health` → `{ "status": "ok" }`
- Test setup: Vitest + Supertest + `mongodb-memory-server` helper
- `.env.example` documenting all required and optional variables
- Single-service production build: Express serves `client/dist`, `/api`, and `/ws` on one origin

> Note: `STAGES.md` was not present in the workspace, so Stage 0 is scoped strictly to the scaffold items above (no auth, data models, simulator, WebSocket feed, or AI modules yet).

## Local Development

```bash
cp .env.example .env
# Edit .env and set MONGODB_URI and JWT_SECRET (min 16 chars)
npm install
npm test
npm run build
```

Run server and client separately in dev (Vite proxies `/api` and `/ws` to `http://localhost:4000`):

```bash
npm run dev:server
npm run dev:client
```

Run the single-service production build locally:

```bash
npm run build
npm start
```

## API Contract & JSON Wrappers

| Endpoint | Wrapper / Response Shape | Notes |
|---|---|---|
| `GET /api/health` | `{ "status": "ok" }` | Implemented in Stage 0 |
| `POST /api/auth/signup` | `{ "token", "user" }` | Planned (Stage 1+); ignores any `role` in body |
| `POST /api/auth/login` | `{ "token", "user" }` | Planned (Stage 1+) |
| `GET /api/matches` | `{ "matches": [...] }` | Planned (Stage 1+) |
| `GET /api/matches/:id/balls?since=<seq>` | `{ "balls": [...] }` | Planned (Stage 1+); ascending after `seq` |
| `POST /api/matches/:id/predictions` | `{ "prediction": { ... } }` | Planned (Stage 1+); `bucket`: `0-5`, `6-10`, `11+` |
| `GET /api/matches/:id/leaderboard` | `{ "leaderboard": [...] }` | Planned (Stage 1+) |
| `POST /api/matches/:id/chat` | `{ "message": { ... } }` | Planned (Stage 1+) |
| `POST /api/matches/:id/ask` | `{ "answer": "..." }` | Planned (Stage 1+) |
| `POST /api/matches/:id/simulate` | `{ "ball": { ... }, "state": { ... } }` | Planned (Stage 1+); admin only |

## Assumptions & Trade-offs

- **LLM env vars are optional:** When `LLM_PROVIDER`, `LLM_API_KEY`, or `LLM_MODEL` are missing, the server logs a startup warning and falls back to template commentary, the local English/Hindi/Hinglish abuse list, and keyword intent matching for Ask.
- **Single-service deployment:** Express 4 serves the compiled Vite bundle (`client/dist`) with an SPA fallback excluding `/api` and `/ws`. Native `ws` will share the same Node `http.Server`.
- **`mongodb-memory-server` is a `devDependency`:** Production installs (`npm install --omit=dev` or Render build) will not download a local MongoDB binary.
- **Region alignment:** Both Render and MongoDB Atlas should be provisioned in Singapore (preferred on Render) or Mumbai (Atlas nearest option) to minimize database round-trip latency.
- **Auth env vars:** `ADMIN_EMAIL` / `ADMIN_PASSWORD` are optional in dev/test and should be set in production.

## Deploy Steps (Render + MongoDB Atlas)

### 1. MongoDB Atlas (Database)
1. Create a free M0 (or dedicated) cluster in **MongoDB Atlas**.
2. Choose region **AWS / Singapore (`ap-southeast-1`)** (or **Mumbai `ap-south-1`**). Prefer matching Render's region.
3. Under **Database Access**, create a database user with read/write permissions and copy the password.
4. Under **Network Access**, allow connections from your Render service (for quick competition setup, `0.0.0.0/0` — restrict to Render egress IPs if available on your plan).
5. Copy the **Drivers** connection string (`mongodb+srv://...`) and include a database name, e.g. `/krikbuzz`.

### 2. Render (Single Web Service)
1. Push this repo to GitHub/GitLab (make sure `.env` is not committed).
2. In Render, click **New → Web Service** and connect the repository.
3. Configure the service:
   - **Region:** **Singapore** (matches Atlas `ap-southeast-1`).
   - **Runtime:** Node (Node 20+ via `engines` in `package.json`).
   - **Root Directory:** *(leave blank — repo root)*
   - **Build Command:** `npm install && npm run build`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/api/health`
   - **Instance Type:** Starter or higher recommended for always-on WebSockets + simulator (avoid free tier sleeping if live continuity is required during grading).
4. Add **Environment Variables** in Render:
   - `NODE_ENV` = `production`
   - `MONGODB_URI` = `<your Atlas mongodb+srv://... string>`
   - `JWT_SECRET` = `<random string, 32+ chars>`
   - `JWT_EXPIRES_IN` = `7d`
   - `ADMIN_EMAIL` = `<admin email>`
   - `ADMIN_PASSWORD` = `<strong admin password>`
   - `ADMIN_NAME` = `Admin`
   - `LLM_PROVIDER` = `<optional provider name>`
   - `LLM_API_KEY` = `<optional API key>`
   - `LLM_MODEL` = `<optional model name>`
   *(Do not set `PORT` unless needed; Render injects `PORT` automatically and the server binds to `0.0.0.0:$PORT`.)*
5. Click **Create Web Service** and wait for the deploy to finish.

### 3. Verify Deployment
1. Open `https://<your-app>.onrender.com/api/health` → expect `{"status":"ok"}`.
2. Open `https://<your-app>.onrender.com/` → expect the Krikbuzz Live page showing **API status: ok**.
3. Check Render **Logs** for `[db] Connected to MongoDB` and `[server] Listening on http://0.0.0.0:...`.
