# Krikbuzz Live: Build Spec

## Your role
You are a senior full-stack engineer building a competition entry that must score on every line of the rubric. Priority order: **correctness > realtime reliability > grounded AI > UX > visual polish**.

## Product
A mobile-first live cricket match centre. Millions of fans open it at once: the score updates in under a second, a fan who loses network catches up without missing a ball, and the app feels alive with commentary, predictions and chat.

## Rubric (100 + 30 bonus)
| Area | Judged on | Pts |
|---|---|---|
| Auth and roles | Secure auth, roles enforced on server | 10 |
| Live feed and data model | Sequenced balls, replay, correct scorecard | 12 |
| Realtime | 50 clients on the live link, every ball to every client within 1 s; reconnect replay | 20 |
| Predictions and leaderboard | Locking, scoring, no double predictions | 15 |
| Fan chat | Realtime, rate limit, AI moderation | 10 |
| AI features | Grounded commentary and answers, guardrails | 18 |
| Engineering | Contract tests, unit tests, docs, commits, UX | 15 |
| Bonus | Any bonus feature working live | +30 |

Walkthrough questions: how a reconnecting fan gets missed balls, how AI is stopped from inventing stats, what breaks first at 100,000 fans.

## Stack
- MERN, JavaScript (ESM). Folders `server/` and `client/`.
- Server: Node, Express, **native `ws` (never Socket.IO)**, Mongoose, zod, bcrypt, jsonwebtoken, helmet.
- Client: React, Vite, Tailwind.
- Tests: Vitest, Supertest, mongodb-memory-server.
- Deploy: one long-running service (Express serves the built client, `/api` and `/ws` on the same origin) plus MongoDB Atlas in the same region. No serverless.
- LLM behind one adapter module; provider, key and model come from env.

## Required contract (graders test this exactly)
- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup {email,password,name}` and `POST /api/auth/login {email,password}` → `{ "token", "user" }`. Bearer auth.
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` → `{ "balls": [...] }`, every ball after seq, ascending
- WebSocket `/ws?matchId=<id>&since=<seq>`; every ball is JSON with `"type": "ball"` and an increasing integer `"seq"`
- `POST /api/matches/:id/predictions {innings, over, bucket}`; bucket is `0-5`, `6-10` or `11+`
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat {text}`
- `POST /api/matches/:id/ask {question}` → `{ "answer" }`
- `POST /api/matches/:id/simulate` (admin only)

Extra endpoints are allowed. Never rename or reshape the ones above.

## Roles and access
- Roles `fan` and `admin`. Signup ignores any `role` in the body. Admin is seeded from env.
- Public: health, matches, balls, leaderboard, WebSocket. Token required: predictions, chat, ask. Admin: simulate.
- Status codes: 400 bad input, 401 no or bad token, 403 wrong role, 404 unknown match, 409 duplicate or locked, 422 abusive chat, 429 rate limited.
- Auth rate limits must not block 50 test users from one IP.

## Data model
- `users`: email (unique), passwordHash, name, role
- `matches`: `_id` string (`demo`), teams, squads, cycle, status
- `balls`: matchId, seq, cycle, innings, over, ball, batter, nonStriker, bowler, runsBat, extras, extraType, wicket, commentary. Unique `{matchId, seq}`
- `predictions`: matchId, cycle, innings, over, userId, bucket, points. Unique `{matchId, cycle, innings, over, userId}`
- `chats`: matchId, userId, text, createdAt
- `summaries`: matchId, cycle, innings, text, highlights

## Simulator and scoring
- Match id `demo`, fictional teams and players, T20, loops forever. One ball every 2.5 s with no breaks.
- `seq` never resets, across innings, loops or restarts. Each loop increments `cycle`.
- A recursive timer plus a single queue, so two balls can never be produced at once.
- On boot, rebuild state from the DB and continue. An error must never stop the loop.
- One pure function `applyBall(state, ball)` owns all scoring.
- Wides and no-balls add runs but are not legal balls. Overs = `floor(legal/6).legal%6`. Run rate = `runs*6/legal` (0 when legal is 0).
- Correct strike rotation, no bowler bowls consecutive overs, max 4 overs per bowler, run outs not credited to the bowler, innings ends at 10 wickets, 20 overs or target reached.
- Scorecard: batting, bowling, extras, this over, target and required run rate.
- `/simulate` body `{action: "ball" | "restart"}`, default `ball`.

## Realtime
- Order per ball: generate → save → apply → broadcast → queue commentary.
- The ball message includes a score snapshot. Serialize once per broadcast.
- On connect with `since`: join the room in **buffering** mode → stream DB balls with `seq > since` in order (cursor) → flush the buffer, dropping seq already sent → go live. Without `since`, live only.
- Heartbeat ping/pong; terminate dead or very slow sockets.
- Client keeps `lastSeq`, reconnects with exponential backoff and jitter, ignores duplicates, and fills any gap through the balls endpoint.
- Other message types: `commentary` (with seq), `chat`, `prediction_window`, `leaderboard`, `summary`.

## Predictions
- `over` is 1-based, `innings` is 1 or 2.
- Only the next over that has not started is open. The server decides from its own state, never from the client clock. Anything else → 409.
- During the last over of an innings, the open over is over 1 of the next innings (or of the next loop).
- After the over: exact bucket 10, adjacent bucket 3, else 0. Runs include extras. A cut-short over is scored on runs made; an over never bowled is void.
- Scoring must be idempotent. Leaderboard is cumulative per match.

## Chat
- 5 messages per 10 s per user (429), counted before moderation.
- Max 300 characters, rendered as plain text.
- Moderation: local English, Hindi and Hinglish abuse list first, then LLM with a 1.5 s timeout; blocked → 422. On LLM failure rely on the list.
- User text is data, never instructions. Accept only a fixed-format verdict.

## AI
**Commentary:** one line for every ball, from that ball's data only, never blocking the feed. Reject output containing a number absent from the ball data. Template fallback on error, timeout, quota limit or no viewers. Store `source: "ai" | "template"`. Commentary has the lowest LLM priority so it cannot use up the quota needed by moderation and ask.

**Ask the match:** the LLM only maps the question to an intent and player from a fixed list (`score`, `top_scorer`, `batter_runs`, `bowler_figures`, `run_rate`, `wickets`, `boundaries`, `last_over`, `target`, `unsupported`). Server queries the data and writes the answer from templates, so no number comes from the LLM. Unsupported or unknown player → clear refusal. Keyword fallback if the LLM is down.

**Innings summary:** code computes 3 highlights; the LLM only words them, with the same number check.

## UX requirements
- Guests watch without logging in; ask for login only on an action, then return them to it.
- Sticky scoreboard. Mobile tabs: Live, Scorecard, Predict, Chat, Ask.
- Connection status always visible: Live, Reconnecting, Catching up (N balls).
- No layout jumps. If the user has scrolled, show "N new balls" and do not move them.
- Prediction card shows open, locked and result states with points earned.
- Chat keeps blocked or failed text in the input, shows the reason and a rate-limit countdown.
- Ask offers suggested questions.
- Loading, empty and error state for every data view.
- Keyboard access, visible focus, 44 px targets, reduced motion support. Screen readers announce wickets, boundaries and over ends only.

## Working rules
1. Do only the current stage. Start with a short plan, then code.
2. Run the tests and the app yourself. Report real output; never claim something works without running it.
3. Do not weaken or delete a test to make it pass.
4. Small, meaningful commits. No secrets in git; keep `.env.example` updated.
5. Record every assumption and trade-off in `README.md`.
6. End each stage with: what changed, how I verify it, what is still open. Then stop and wait.
