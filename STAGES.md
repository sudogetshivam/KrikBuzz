# Stage prompts

Put `SPEC.md` in the repo root. Paste one stage at a time. Move on only after "Done when" passes.

## Stage 0: Setup and early deploy
```
Read SPEC.md fully. Do not write code yet: list unclear or risky points and propose the folder structure. After I approve, scaffold server/ and client/, env validation, GET /api/health, a test setup, .env.example, and a single-service build. Give me exact deploy steps.
```
Done when: `/api/health` works on the live URL.

## Stage 1: Auth and roles
```
Read SPEC.md. Do Stage 1: signup, login, JWT middleware, role guard, admin seed from env, validation and rate limiting. Write contract tests including: role in signup body is ignored, and fan gets 403 on an admin route.
```
Done when: tests pass.

## Stage 2: Scoring engine
```
Read SPEC.md. Do Stage 2: the pure applyBall function and ball generator only, no DB or sockets. Unit test wides, no-balls, strike rotation, bowler limits, run outs, all out, chase completed and scorecard totals. Simulate 100 full matches and assert the invariants.
```
Done when: 100 matches run with zero invariant failures.

## Stage 3: Simulator, storage and REST
```
Read SPEC.md. Do Stage 3: models and indexes, looping simulator with restart recovery, /matches, /matches/:id (state and scorecard), /balls?since and admin /simulate. Test that seq stays increasing across a loop and a restart.
```
Done when: kill and restart the server; the match resumes without duplicate or missing seq.

## Stage 4: Realtime (highest marks)
```
Read SPEC.md. Do Stage 4: the /ws hub with buffered replay and heartbeat. Add scripts/loadtest.js that opens 50 clients, randomly disconnects some, reconnects with since, and reports missed, duplicate and out-of-order balls plus p95 latency. Test the race where a ball arrives during replay. Then give me steps to run it against the live URL.
```
Done when: live run shows 0 missed, 0 duplicates, 0 out of order, under 1 s.

## Stage 5: Live UI
```
Read SPEC.md. Do Stage 5: mobile-first scoreboard, ball feed, scorecard, login flow and the useMatchSocket hook, following the UX requirements. Keep visuals clean and simple.
```
Done when: on a phone, airplane mode for 20 s then back shows every ball.

## Stage 6: Predictions and leaderboard
```
Read SPEC.md. Do Stage 6: window logic, locking, idempotent scoring, leaderboard and the prediction UI. Test duplicate and concurrent submissions, late submissions, innings change, loop change and restart during an over.
```
Done when: tests pass and a full over scores correctly on screen.

## Stage 7: Chat and moderation
```
Read SPEC.md. Do Stage 7: chat API, broadcast, recent history, rate limit, two-layer moderation and chat UI. Test the 6th message, abusive text in English and Hinglish, prompt injection attempts and LLM timeout.
```
Done when: tests return 429 and 422 correctly.

## Stage 8: AI features
```
Read SPEC.md. Do Stage 8: LLM adapter, commentary queue, Ask the match and innings summary. Test that no answer contains a number that is not in the database, unanswerable questions are refused, and the feed keeps running with the LLM disabled.
```
Done when: it works with a real key and with no key.

## Stage 9: Hardening and docs
```
Read SPEC.md. Act as a strict judge. Audit the app against every rubric row and contract line, list failures with severity, and wait for my approval before fixing. Then finish README: setup, architecture diagram, admin test login setup, assumptions, load test results, and what breaks first at 100k fans.
```
Done when: every rubric row has a test or a manual proof.

## Stage 10: Bonus
```
Read SPEC.md. Add a PWA so the last scorecard opens offline, clearly marked as stale with its time. Do not cache authenticated responses or break live updates.
```
Done when: the live link opens the scorecard in airplane mode.

## Stage 11: Redis scaling (only if time remains)
```
Read SPEC.md. Add optional Redis pub/sub so two instances serve the same match. Exactly one instance runs the simulator, using a renewable lock with failover. Keep single-instance mode working without Redis.
```
Done when: clients on both instances receive the same seq, and killing the leader does not stop the match.
