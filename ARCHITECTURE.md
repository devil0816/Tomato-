# Tomato Dispatch Backend — Architecture

## 1. System Overview

Tomato is a modular single-deployable Node.js/TypeScript backend designed for 50,000 orders/day in one city with sub-second dispatch, live GPS tracking, payment webhook verification, and grounded AI support.

```mermaid
flowchart LR
  C["Customer / Restaurant / Rider"] --> API["HTTP API (Express + Zod + JWT RBAC + Rate Limiter)"]
  P["Payment Provider"] --> WH["POST /api/payments/webhook (Raw Body HMAC-SHA256)"]
  API --> DB[("SQLite WAL (BEGIN IMMEDIATE + Partial Unique Indexes)")]
  WH --> DB
  API --> LOC["Spatial Grid LocationStore (O(1) writes, 60s TTL, Redis GEO mirror)"]
  API -- "enqueue (async)" --> Q["Async Dispatch Queue & Worker"]
  Q --> DB
  Q --> LOC
  API --> BUS["EventBus (Pub/Sub)"]
  Q --> BUS
  BUS --> SSE["SSE Gateway: GET /api/orders/:id/track"]
  API --> AI["Grounded AI Support (Tool Calling + Delay Classifier)"]
  AI --> DB
  AI --> LOC
```

## 2. Module Boundaries

| Layer | Files | Responsibility |
| --- | --- | --- |
| Entry & Wiring | `src/server.ts`, `src/app.ts`, `src/config.ts` | Env config, raw-body capture for webhooks, request IDs, CORS, graceful shutdown |
| Database | `src/db/database.ts`, `src/db/schema.sql` | SQLite WAL, foreign keys, `CHECK` constraints, partial unique indexes, `BEGIN IMMEDIATE` transactions |
| Cross-Cutting | `src/lib/auth.ts`, `errors.ts`, `validation.ts`, `rateLimiter.ts`, `geo.ts` | `scrypt` hashing, JWT RBAC, Zod validation, consistent error envelope, token-bucket rate limiter, Haversine & spatial grid helpers |
| Stores | `src/stores/locationStore.ts`, `src/stores/eventBus.ts` | In-memory spatial grid with write-behind DB batching + optional Redis GEO mirror; pub/sub event bus |
| Domain Services | `stateMachine.ts`, `orderService.ts`, `paymentService.ts`, `dispatchService.ts`, `dispatchWorker.ts`, `etaService.ts`, `surgeService.ts`, `supportService.ts` | Order lifecycle, idempotency, HMAC webhook verification, async dispatch, batching, surge pricing, dynamic ETA, grounded AI support |
| Transport | `src/routes/*.ts`, `src/docs/openapi.ts` | REST endpoints, SSE live stream, eval hooks, OpenAPI 3.1 spec at `/openapi.json` and Swagger UI at `/docs` |

## 3. Data & Concurrency Model (Preventing Double Assignment)

Safety is enforced across **three independent layers** so neither concurrent HTTP requests nor parallel dispatch ticks can ever double-assign an order or overload a rider:

1. **Database Constraints (`src/db/schema.sql`)**:
   - `idx_one_pending_offer_per_order`: partial unique index on `dispatch_offers(order_id) WHERE status = 'PENDING'`.
   - `idx_one_accepted_offer_per_order`: partial unique index on `dispatch_offers(order_id) WHERE status = 'ACCEPTED'`.
   - `CHECK (active_orders >= 0 AND active_orders <= capacity)` on `riders`.
2. **Atomic `BEGIN IMMEDIATE` Transaction (`DispatchService.acceptOffer`)**:
   - Acquires SQLite's write lock upfront so concurrent writers serialize without deadlocks.
   - Conditionally increments rider load (`WHERE id = ? AND active_orders < capacity`). Returns `409 RIDER_AT_CAPACITY` if `changes !== 1`.
   - Conditionally claims the order (`WHERE id = ? AND rider_id IS NULL AND status = 'READY'`). Rolls back the rider increment and returns `409 ORDER_ALREADY_ASSIGNED` if `changes !== 1`.
   - Marks the offer `ACCEPTED` and cancels any stray pending offers for that order.
3. **Fair Candidate Spreading**:
   - Candidate selection accounts for `active_orders + pending_offers < capacity`, preventing concurrent ready orders from piling onto the same closest rider.

## 4. Async Dispatch & Timeout Handling

- Marking an order `READY` **never** runs dispatch inside the HTTP request. After the DB commit, `orderService` calls `dispatchWorker.enqueue(orderId)`, which drains asynchronously via `setImmediate` in bounded slices (15 jobs per slice) so HTTP endpoints remain responsive during bursts.
- Search radii expand dynamically (`5 km → 10 km → 20 km`).
- Each offer has a 30-second acceptance window (`OFFER_TIMEOUT_MS`).
- **Late accepts after timeout**:
  - A background sweeper (`offerSweepIntervalMs`) marks overdue offers `EXPIRED` and re-enqueues the order for the next nearest eligible rider.
  - If a rider calls `accept` before the sweeper tick runs, `acceptOffer()` checks `now >= offer.expires_at` inside the atomic transaction, flips the offer to `EXPIRED`, publishes `dispatch.offer_expired`, and returns **`409 OFFER_EXPIRED`**.

## 5. High-Frequency Rider Location Scaling

- **O(1) spatial grid (`src/stores/locationStore.ts`)**: Pings (~every 5s per rider) update an in-memory map and move rider IDs between ~1.1 km grid cells only when crossing a cell boundary.
- **Write-behind batching**: Dirty rider IDs are buffered and flushed to SQLite inside a single transaction every `1500ms` rather than committing synchronously per ping. Stale timestamps flush immediately so DB reads never resurrect an expired online status.
- **Sparse radius optimization**: Queries scan only intersecting cells, and switch to iterating active cells directly when expanding over large radii in a sparse fleet.
- **60-second offline detection**: Enforced lazily during every `findNearby` query and periodically by the stale-rider sweeper.
- **Horizontal scale path**: Setting `REDIS_URL` pipelines `GEOADD` and `ZADD` heartbeat updates to Redis; `LocationStore` and `EventBus` sit behind narrow interfaces for multi-node Redis GEO / Pub/Sub and Postgres/PostGIS.

## 6. State Machine, Idempotency & Payment Webhooks

- Legal transitions: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (`CANCELLED` allowed only before `PICKED_UP`).
- `POST /api/orders` requires `Idempotency-Key`, storing `(actor_id, key, canonical_body_hash)` in `idempotency_keys`. Same key + same payload replays the original order; same key + different payload returns `409 IDEMPOTENCY_CONFLICT`.
- `POST /api/payments/webhook` verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` over exact raw bytes with `crypto.timingSafeEqual`, enforces a 300s replay window, checks amount match, and deduplicates event IDs in `payment_events`. `PLACED → ACCEPTED` is blocked (`409 PAYMENT_REQUIRED`) until payment succeeds.

## 7. Realtime Tracking & Dynamic ETA

- `GET /api/orders/:id/track` opens a Server-Sent Events stream (`Authorization: Bearer <jwt>` or `?token=<jwt>`).
- Sends an immediate `snapshot` followed by `order.status`, `order.assigned`, `dispatch.offer_created`, `dispatch.offer_expired`, `rider.location`, and `eta.update`, with 15s keepalive heartbeats.
- ETA adapts to trip phase (`PREPARING`, `AWAITING_RIDER`, `TO_PICKUP`, `TO_DROPOFF`), live Haversine distance, and current surge traffic factor.

## 8. Grounded AI Support & Delay Classification

- `POST /api/support/ask` executes real read-only tool calls (`get_order`, `get_order_events`, `get_dispatch_history`, `get_rider_live_status`, `classify_delay`) scoped to the caller's order authorization.
- Answers only cite tool outputs and explicitly refuse to invent status for unknown orders.
- Delay classifications persist to `delay_classifications` for `GET /api/ops/delays`. Uses Gemini synthesis when `GEMINI_API_KEY` is configured, with deterministic tool-grounded synthesis as fallback.

## 9. Bonus Features

- **2-order route batching**: When `BATCHING_ENABLED=true`, riders carrying 1 order (capacity ≥ 2) can receive a second order with pickup proximity ≤ 1 km and dropoff detour ≤ 2.5 km.
- **Surge-aware scoring**: Real-time demand/supply ratio produces a `1.0x–2.5x` multiplier reflected in delivery fee, ETA traffic factor, and batch prioritization.
- **Rate limiting**: Token-bucket limiter with separate budgets for general API requests and high-frequency location pings, returning `429` with `Retry-After` and `X-RateLimit-*` headers.

## 10. Key Data Model

```mermaid
erDiagram
  users ||--o{ restaurants : owns
  users ||--o| riders : profile
  users ||--o{ orders : places
  restaurants ||--o{ orders : prepares
  riders ||--o{ orders : delivers
  orders ||--o{ order_events : logs
  orders ||--o{ dispatch_offers : offered_via
  riders ||--o{ dispatch_offers : receives
  orders ||--o{ payment_events : paid_by
  orders ||--o{ delay_classifications : diagnosed_by
  users ||--o{ idempotency_keys : scopes
```

Core tables in `src/db/schema.sql`: `users`, `restaurants`, `riders` (with `CHECK (active_orders >= 0 AND active_orders <= capacity)`), `orders`, `order_events`, `idempotency_keys`, `dispatch_offers` (with partial unique indexes ensuring at most one `PENDING` and one `ACCEPTED` offer per order), `payment_events` (PK on `event_id` for idempotency), `delay_classifications`, and `support_logs`.

## 11. Key Trade-Offs

| Decision | Benefit | Trade-Off |
| --- | --- | --- |
| SQLite WAL (`node:sqlite`) + `BEGIN IMMEDIATE` | Zero external services, zero native build errors, strict serialized writes for atomic dispatch | Single-writer node; multi-region/high-write scale requires migrating to PostgreSQL |
| In-memory spatial grid + write-behind batch flush | O(1) GPS writes, sub-ms nearest-rider queries, avoids 200+ sync commits/sec | Unflushed pings (<1.5s) lost on hard crash; mitigated by optional Redis GEO mirror & graceful shutdown flush |
| In-process async FIFO queue (`setImmediate` slices) | True async dispatch decoupled from HTTP request latency with zero broker setup | Not durable across process crashes by itself; mitigated by startup recovery of unassigned `READY` orders |
| SSE over WebSockets | Simple unidirectional HTTP streaming, native browser `EventSource`, effortless proxy compatibility | No bidirectional rider-ping channel over the same socket (riders ping via `POST /api/riders/:id/location`) |
| Auto-accept on `payment.succeeded` + idempotent re-accept | Works whether callers expect webhook to transition to `ACCEPTED` or subsequently call `status: ACCEPTED` | Slightly looser than requiring a separate manual accept step after payment |
| Deterministic tool-calling fallback for AI support | Guaranteed zero-hallucination grounded answers even without external LLM API keys/latency | Less conversational phrasing than when `GEMINI_API_KEY` is configured |

## 12. Multi-Instance Evolution Path

1. Replace SQLite with PostgreSQL (+ PostGIS) keeping the same constraints and `SELECT ... FOR UPDATE SKIP LOCKED` / conditional updates.
2. Promote Redis from mirror to primary for GEO queries, heartbeat expiry, distributed dispatch queue (Redis Streams / BullMQ), and Pub/Sub fan-out across horizontally scaled SSE gateway pods.
3. Add OpenTelemetry tracing, Prometheus histograms, and per-zone surge tuning.
