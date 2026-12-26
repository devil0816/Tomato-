# Tomato Dispatch Backend

Production-grade real-time food delivery dispatch, location ingestion, signed payment webhooks, live SSE tracking, and grounded AI support backend — built for **50,000 orders/day in one city**.

- **Interactive OpenAPI / Swagger Docs**: `GET /docs` (JSON spec at `/openapi.json`)
- **Live Ops Console (optional UI)**: `GET /`
- **Health & Readiness**: `GET /health`, `GET /ready`
- **Live Metrics & Safety Invariants**: `GET /api/ops/metrics`

---

## Architecture

```mermaid
flowchart LR
  C["Customer / Restaurant / Rider"] --> API["Order & Rider HTTP API (Express + Zod + JWT RBAC + Rate Limiter)"]
  P["Payment Provider"] --> WH["POST /api/payments/webhook (Raw Body HMAC-SHA256 + Replay Guard)"]
  API --> DB[("SQLite WAL (BEGIN IMMEDIATE ACID + Partial Unique Indexes)")]
  WH --> DB
  API --> LOC["Spatial Grid LocationStore (O(1) writes, 60s TTL, optional Redis GEO mirror)"]
  API -- "enqueue (async)" --> Q["Async Dispatch Queue & Worker (setImmediate slices)"]
  Q --> DB
  Q --> LOC
  API --> BUS["EventBus (Pub/Sub)"]
  Q --> BUS
  BUS --> SSE["SSE Gateway: GET /api/orders/:id/track"]
  API --> AI["Grounded AI Support (Tool-Calling Engine + Ops Delay Classifier)"]
  AI --> DB
  AI --> LOC
```

### Core Modules
| Module | Responsibility |
| --- | --- |
| `src/db/schema.sql`, `src/db/database.ts` | SQLite WAL schema, foreign keys, `CHECK` constraints, partial unique indexes, `BEGIN IMMEDIATE` transactions |
| `src/lib/auth.ts`, `src/lib/errors.ts`, `src/lib/validation.ts` | `scrypt` password hashing, JWT RBAC (`customer`, `restaurant`, `rider`, `admin`), Zod validation, consistent error envelope |
| `src/lib/rateLimiter.ts` | **Bonus**: Token-bucket rate limiter with separate high-frequency budget for rider GPS pings and `X-RateLimit-*` headers |
| `src/stores/locationStore.ts` | High-frequency spatial grid index (~1.1 km cells), write-behind batch DB persistence, lazy + swept 60s offline detection, optional Redis GEO + heartbeat mirror |
| `src/services/stateMachine.ts`, `src/services/orderService.ts` | Strict `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` state machine, cancellation rules, `Idempotency-Key` protection, payment gating |
| `src/services/paymentService.ts` | Constant-time HMAC-SHA256 raw-body signature verification, timestamp replay window (300s), idempotent `payment_events` table |
| `src/services/dispatchService.ts`, `src/services/dispatchWorker.ts` | Queue-driven async dispatch worker (never runs inside HTTP requests), expanding radii, atomic offer accept, 30s offer timeout & auto-fallback, **Bonus**: 2-order route batching |
| `src/services/surgeService.ts`, `src/services/etaService.ts` | **Bonus**: Real-time demand/supply surge multiplier; phase-aware dynamic ETA (`TO_PICKUP` vs `TO_DROPOFF`) |
| `src/services/supportService.ts` | Grounded AI support executing real read-only tool calls (`get_order`, `get_order_events`, `get_dispatch_history`, `get_rider_live_status`, `classify_delay`); optional Gemini synthesis with deterministic fallback |

---

## Requirements & Contract Checklist

### Required Endpoints
| Method & Path | Auth | Notes |
| --- | --- | --- |
| `POST /api/orders` | `customer` / `admin` | Requires `Idempotency-Key` header. Returns order JSON including `id`, `status`, `total`. |
| `GET /api/orders/:id` | Owner / assigned rider / `admin` | Order JSON with `id`, `status`, `total`, `eta`, and state history `events`. |
| `POST /api/orders/:id/status` | Role-guarded | Enforces state machine; `ACCEPTED` requires succeeded payment; `READY` enqueues async dispatch. |
| `POST /api/riders/:id/location` | `rider` / `admin` | High-frequency GPS ping (~5s). Updates ETA and broadcasts to SSE subscribers. Silent >60s → offline. |
| `GET /api/riders/:id/offers` | `rider` / `admin` | Returns `{"offers": [{"offer_id", "order_id", ...}]}` for active unexpired offers. |
| `POST /api/riders/:id/offers/:offerId/accept` | `rider` / `admin` | Atomic accept preventing expired accepts, double assignment, and over-capacity. |
| `POST /api/riders/:id/offers/:offerId/reject` | `rider` / `admin` | Rejects offer and immediately enqueues next-rider dispatch. |
| `GET /api/orders/:id/track` | Owner / assigned rider / `admin` | Live Server-Sent Events stream (`Authorization: Bearer <jwt>` or `?token=<jwt>`). |
| `POST /api/payments/webhook` | `X-Signature` HMAC | Verifies `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, rejects stale replays & forged payloads, idempotent by event `id`. |
| `POST /api/support/ask` | Authenticated (scoped) | Grounded answers from live DB/location tool calls + delay reasons. Never invents statuses. |
| `GET /api/ops/delays` | `admin` / `restaurant` | Aggregated delay classifications and evidence. |
| `GET /api/ops/metrics` | Public | Surge multiplier, dispatch p50/p95 latency, batch counts, and live invariant checks. |
| `POST /api/eval/actors` | Enabled via `ENABLE_EVAL_HOOKS=true` | Provisions test riders, restaurants, customers with JWTs near `{lat, lng}`. |
| `GET /docs` | Public | Swagger UI OpenAPI 3.1 documentation. |

### Consistent Error Format
```json
{
  "error": {
    "code": "INVALID_TRANSITION",
    "message": "Illegal state transition from 'PLACED' to 'DELIVERED'",
    "details": { "from": "PLACED", "to": "DELIVERED", "allowed_next": ["ACCEPTED", "CANCELLED"] },
    "request_id": "req_a1b2c3d4e5f6"
  }
}
```

### SSE Events (`GET /api/orders/:id/track`)
- `snapshot` — sent immediately on connect with status, rider location, pickup/dropoff, and ETA
- `order.status` — every state transition
- `order.assigned` — rider assigned with initial ETA and batch metadata
- `dispatch.offer_created` / `dispatch.offer_expired` — dispatch lifecycle visibility
- `rider.location` — live GPS updates as the assigned rider moves
- `eta.update` — dynamically recalculated ETA and remaining distance

---

## Walkthrough Answers

### 1. How do you prevent double assignment and over-capacity?
Defense in depth at **both the database schema and transaction layers**:
1. **Partial unique indexes in SQLite** (`src/db/schema.sql`):
   - `idx_one_pending_offer_per_order` guarantees at most **1 `PENDING` offer per order** at any instant.
   - `idx_one_accepted_offer_per_order` guarantees at most **1 `ACCEPTED` offer per order** ever.
2. **Table-level capacity constraint**:
   - `riders.active_orders` has `CHECK (active_orders >= 0 AND active_orders <= capacity)`.
3. **Atomic `BEGIN IMMEDIATE` transaction in `DispatchService.acceptOffer()`**:
   - Acquires SQLite's write lock upfront so concurrent accepts serialize cleanly.
   - Conditionally increments rider capacity: `UPDATE riders SET active_orders = active_orders + 1 WHERE id = ? AND active_orders < capacity` (rejects with `409 RIDER_AT_CAPACITY` if `changes !== 1`).
   - Conditionally claims the order: `UPDATE orders SET rider_id = ?, assignment_version = assignment_version + 1 WHERE id = ? AND rider_id IS NULL AND status = 'READY'` (rolls back the rider increment and returns `409 ORDER_ALREADY_ASSIGNED` if `changes !== 1`).
   - In addition, candidate selection checks `active_orders + pending_offers < capacity` so parallel dispatches spread fairly across free riders.

### 2. What happens when a rider accepts after the 30-second timeout?
- The background offer-expiry sweeper (`offerSweepIntervalMs`) flips overdue offers to `EXPIRED` (`WHERE status = 'PENDING' AND expires_at <= ?`) and immediately enqueues the order for the next nearest eligible rider.
- Even if a late `accept` HTTP request arrives *before* the sweeper tick fires, `acceptOffer()` checks `if (offer.status === 'EXPIRED' || now >= offer.expires_at)` inside the `BEGIN IMMEDIATE` transaction, flips the offer to `EXPIRED`, publishes `dispatch.offer_expired`, increments `lateAcceptsBlocked`, and rejects the request with **`409 OFFER_EXPIRED`**.
- A late accept can never steal an order back from the next rider.

### 3. How do rider location writes scale?
- **O(1) in-memory spatial grid (`src/stores/locationStore.ts`)**: Pings update a `Map<riderId, RiderLocationEntry>` and move the rider ID between ~1.1 km grid cells only when crossing a cell boundary.
- **Write-behind batched DB persistence**: Instead of executing 200+ synchronous SQLite commits/sec, dirty rider IDs are buffered and flushed inside a single atomic transaction every `1500ms` (with immediate flush only for explicitly stale timestamps and graceful shutdown).
- **Sparse-circle query optimization**: Radius queries probe only intersecting grid cells, and automatically switch to scanning active cells directly when expanding to large radii (10–20 km) over a sparse fleet — avoiding 1,400+ empty hash lookups.
- **60-second offline detection**: Checked both lazily on every `findNearby` query and periodically by the sweeper so stale riders are never offered orders.
- **Horizontal scale path**: When `REDIS_URL` is configured, pings are pipelined asynchronously into Redis (`GEOADD` + `ZADD` heartbeat sorted set), and the `LocationStore` / `EventBus` interfaces allow swapping to multi-node Redis GEO + Redis Pub/Sub + Postgres/PostGIS.

---

## Quick Start

### Prerequisites
- Node.js `>= 22.5.0` (uses built-in `node:sqlite` — zero native C++ build steps)

### Install, Test, and Run
```bash
cp .env.example .env
npm install
npm test          # Builds TypeScript & runs all 10 integration + concurrency race tests
npm run simulate  # Runs 200 orders & 100 moving riders simulator
npm start         # Starts server on http://localhost:3000 (Swagger at /docs)
```

### Benchmark (300 orders / 100 moving riders)
Run locally via `node dist/scripts/simulate.js --orders 300 --riders 100`:
```text
Simulation completed in 2.69s
   Orders delivered:          300 / 300
   Location pings sent:       599
   Dispatch p50 / p95:        10ms / 301ms
   Batched assignments:       159
   Double assignments (DB):   0
   Double assignments (sim):  0
   Over-capacity riders (DB): 0
```

You can also target a live deployment:
```bash
npx tsx scripts/simulate.ts --url https://your-deployment.example.com --orders 200 --riders 100
```

---

## Environment Variables
| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `./data/tomato.db` | SQLite database path |
| `JWT_SECRET` | dev fallback | Signing secret for JWT tokens (override in prod) |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for `POST /api/payments/webhook` |
| `PAYMENT_WEBHOOK_TOLERANCE_SEC` | `300` | Replay window tolerance in seconds |
| `OFFER_TIMEOUT_MS` | `30000` | Offer acceptance window before fallback to next rider |
| `RIDER_OFFLINE_AFTER_MS` | `60000` | Silence duration after which riders go offline |
| `BATCHING_ENABLED` | `true` | Bonus: batch 2 compatible orders onto one rider route |
| `RATE_LIMIT_ENABLED` | `true` | Bonus: token-bucket API rate limiting |
| `REDIS_URL` | optional | Enables Redis GEO + heartbeat mirror |
| `GEMINI_API_KEY` | optional | Enables Gemini synthesis on top of grounded tool outputs in `/api/support/ask` |

---

## Payment Webhook Note
`POST /api/payments/webhook` verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` over the exact raw request body bytes.
- Unpaid orders cannot transition `PLACED → ACCEPTED` (`409 PAYMENT_REQUIRED`).
- On `payment.succeeded`, the webhook atomically marks `payment_status = 'SUCCEEDED'` and auto-transitions `PLACED → ACCEPTED`. A subsequent restaurant call with `{"status": "ACCEPTED"}` returns `200` idempotently (`Idempotent-Replayed: true`).
- Duplicate webhook `id`s are safely ignored (`200`, `duplicate: true`); expired timestamps (`> 300s` old) and forged/tampered signatures return `401`.

---

## Deployment

### Docker / Docker Compose (with optional Redis GEO)
```bash
docker compose up --build
```

### Render (Blueprint)
This repo includes `render.yaml` preconfigured with `ENABLE_EVAL_HOOKS=true` and `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`. Push to a **public GitHub repository** and connect it in Render.

---

## Test Logins & Actor Provisioning

No hardcoded user accounts are required. Create fresh test actors with JWT tokens in one call:
```bash
curl -X POST https://tomato-wumu.onrender.com/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders": 2, "restaurants": 1, "customers": 1, "near": {"lat": 28.6139, "lng": 77.209}, "rider_capacity": 2}'
```
Returns `{ "riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}] }`. You can also register/log in normally via `POST /api/auth/register` and `POST /api/auth/login` with roles `customer`, `restaurant`, `rider`, or `admin`.

---

## Feature Status

| ID | Requirement | Status |
| --- | --- | --- |
| M1 | Auth & roles (JWT RBAC), Zod validation, consistent error envelope, `/docs` OpenAPI | Done |
| M2 | Order state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancel rules) & `Idempotency-Key` | Done |
| M3 | High-frequency rider locations (O(1) spatial grid, write-behind batching, 60s offline expiry, optional Redis GEO) | Done |
| M4 | Async queue dispatch, 30s timeout & fallback, late-accept rejection, atomic double-assignment & capacity safety | Done |
| M5 | Live SSE tracking (`GET /api/orders/:id/track`) with dynamic ETA | Done |
| M6 | Signed payment webhook (raw-body HMAC-SHA256, 300s replay guard, idempotency, payment gate before `ACCEPTED`) | Done |
| M7 | Grounded AI support (`POST /api/support/ask`) via real tool calls + ops delay classification (`GET /api/ops/delays`) | Done |
| G1 | Integration tests for auth, state machine, webhooks, SSE, AI support, and dispatch races (10/10 passing) | Done |
| G2 | Simulator script (`scripts/simulate.ts`) verified at 300 orders / 100 moving riders | Done |
| Bonus | 2-order route batching, real-time surge pricing/scoring, token-bucket rate limiting | Done |

---

## AI Usage Log

- Used an AI coding assistant (Antigravity / Gemini) to scaffold the Express/TypeScript modules, SQLite schema, OpenAPI 3.1 spec, integration tests, simulator script, `Dockerfile`/`render.yaml`, and documentation.
- Verified and debugged iteratively using `npm test` (10/10 passing), the 300-order/100-rider simulator (fixing stale-ping SQLite persistence, N+1 candidate lookups, sparse 20 km grid scans, and simulator `POST` accept calls), and live smoke + concurrency tests against `https://tomato-wumu.onrender.com/`.
- AI support runtime (`POST /api/support/ask`) uses read-only live tool calls with deterministic grounded synthesis by default and optional Gemini synthesis when `GEMINI_API_KEY` is configured.
