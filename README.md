# Azzurro Hotel, An Autonomous Operations Agent & Console

A Node.js & Express.js application that runs the Azzurro Hotel API autonomously while giving the operator a live front-desk operations console for mid-day notices, SLA monitoring, and instant manual overrides.

## Key Features

- **Rate-limited, fault-tolerant API client** (`src/apiClient.js`): Keeps requests strictly under the 5 req/s ceiling (default 3.5 req/s), handles transient 429/5xx retries, matches room ID formats dynamically, and never blindly retries non-idempotent `POST /reply` calls.
- **Event-first state store with crash recovery** (`src/stateStore.js`): Treats `GET /events?after=N` as real-time ground truth so hourly stale `GET /bookings` snapshots never overwrite newer cancellations, updates, check-outs, or assignments. Persists runtime state to `data/runtime-state.json` so you can modify code and restart mid-day without losing cursor position or replied messages.
- **Optimal room allocation solver** (`src/allocator.js`): Uses a Hungarian minimum-cost matching algorithm + 2-opt swap pass for linked guest bookings (`adjacent` / `same floor`). Respects `step_free`, room size hierarchy (`single` ≤ `double` ≤ `family`), anti-churn inertia, floor-1/family-room preservation, and parsed booking comments.
- **Comment constraint parser** (`src/constraints.js`): Negation-aware NLP rules for mobility/stairs, floor avoidance (`"not ground floor"`), top/high/low floor requests, quiet rooms, room numbers, baby cots/families, and companion bookings. Optionally enriched by Gemini or OpenAI.
- **Message classifier, escalation guard & repair queue** (`src/messageAnalyzer.js`): Classifies messages into the exact 8 valid topics (`room_problem`, `noise`, `late_arrival`, `early_checkin`, `refund`, `lost_property`, `safety`, `question`), replies to `safety` messages first (< 30m SLA), sets `escalate: true` **only** for `safety` or `refund`, prevents false positives like `"in-room safe jammed"` or `"not asking for a refund"`, scrubs any accidental refund promises, and queues physical defects for the repair person.
- **Cleaning & repair schedulers** (`src/scheduler.js`): Never sends a cleaner into an occupied room; enforces cleaner (2 × 30m, 4h SLA) and repair (1 × 45m, 2h SLA) capacity caps, prioritizing waiting guests, safety hazards, held rooms, and earliest SLA deadlines.
- **Mid-day notice engine & Express console** (`src/noticeParser.js`, `src/server.js`, `public/`): Parses plain-English notices (water leaks, floor/room closures, evacuations, lift outages, cleaner shortages, VIP holds, noise) with deadline extraction and one-click plan execution from the browser dashboard at `http://localhost:3000`.

## Dashboard UI

<img width="1706" height="1321" alt="image" src="https://github.com/user-attachments/assets/74bd73f8-fc60-4e83-818c-96b0005eaaa8" />

## Quick Start

1. **Install dependencies** (Node.js 20+ recommended):
   ```bash
   npm install
   ```
2. **Configure `.env`**:
   Copy `.env.example` to `.env` and fill in `HOTEL_API_KEY` (never commit `.env`!).
3. **Run tests & full-day integration simulation**:
   ```bash
   npm test
   ```
4. **Practice against the real Azzurro API**:
   - Start a practice day on the interview page.
   - Start the server straight away:
     ```bash
     npm start
     ```
   - Open `http://localhost:3000` in your browser to watch the 4-floor elevation board, live arrivals, messages, SLA timers, and notice banner.
5. **Handle the mid-day notice**:
   - When a `notice` arrives, it appears in a prominent banner at the top of the console (and in the terminal) with its deadline and suggested actions.
   - Click **Apply suggested plan**, use the **Controls** tab (block/evacuate floors or rooms, adjust cleaner/repair capacity, add VIP holds), or call the local Express override endpoints directly.
   - Set `NOTICE_AUTO_APPLY=true` in `.env` (or toggle it in the **Controls** tab) if you want high-confidence notices executed automatically.

## Local Simulation Mode

To watch the full console operate locally without using your practice/final API key:
```bash
# Terminal 1: start local mock hotel API (runs 06:00-22:00 in ~3 min)
npm run sim

# Terminal 2: point the agent at the mock server
# PowerShell:
$env:HOTEL_API_BASE="http://localhost:4000"; $env:HOTEL_API_KEY="mock-secret-key"; npm start
```

## Optional AI Enrichment

The agent works out-of-the-box in pure deterministic mode (`AI_PROVIDER=none`) with zero external AI dependency. To optionally augment comment parsing, message replies, and notice interpretation with Gemini or OpenAI (with strict deterministic safety guardrails kept on top):
```env
AI_PROVIDER=gemini
GEMINI_API_KEY=your_key_here
```

## Express Control API

- `GET /api/dashboard` — Full live hotel snapshot
- `GET /api/stream` — Server-Sent Events live stream
- `GET /api/notices` — Active notices and rules
- `POST /api/notices/:id/apply` — Apply suggested or custom notice actions
- `POST /api/rules/action` — Block/evacuate/unblock floors or rooms, hold quotas, adjust staff caps
- `POST /api/override/assign` — `{ booking_id, room }`
- `POST /api/override/clean` — `{ room }`
- `POST /api/override/repair` — `{ room }`
- `POST /api/override/reply` — `{ message_id, text, topics, escalate }`
- `POST /api/engine/pause` — `{ paused: true|false }`
- `POST /api/engine/reset` — Clear local state for a fresh day

## Project Structure

```text
src/
  config.js           # Environment config & 20-room catalog
  time.js             # Flexible hotel clock & natural-language time parsing
  apiClient.js        # Rate-limited HTTP client with safe retry policy
  aiClient.js         # Optional Gemini/OpenAI JSON helper
  constraints.js      # Negation-aware booking comment parser
  messageAnalyzer.js  # Topic tagging, escalation guard, refund scrubber, repairs
  noticeParser.js     # Mid-day plain-English notice interpreter
  stateStore.js       # Event-first reconciliation & disk persistence
  allocator.js        # Hungarian min-cost room matching + linked booking 2-opt
  scheduler.js        # Cleaning & repair priority dispatchers
  hotelEngine.js      # Main autonomous polling & execution loop
  server.js           # Express server, SSE stream & manual override API
public/
  index.html, styles.css, app.js  # Azzurro front-desk elevation console
scripts/
  mockHotelServer.js  # Local API simulator & rubric scorer
test/                 # Unit & full-day integration tests (node:test)
```
