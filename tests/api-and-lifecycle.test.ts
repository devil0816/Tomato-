import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { httpJson, signWebhook, startTestServer, waitFor } from './helpers';

const NEAR = { lat: 28.6139, lng: 77.209 };

describe('Tomato API, Auth, State Machine, Payments, Location, SSE, AI Support & Bonus', () => {
  it('M1: auth, RBAC, validation errors, consistent error envelope, and OpenAPI docs', async () => {
    const ts = await startTestServer();
    try {
      // OpenAPI JSON and Swagger UI
      const specRes = await httpJson(`${ts.baseUrl}/openapi.json`);
      assert.equal(specRes.status, 200);
      assert.equal(specRes.json.openapi, '3.1.0');
      assert.ok(specRes.json.paths['/api/orders']);
      assert.ok(specRes.json.paths['/api/payments/webhook']);

      const docsRes = await fetch(`${ts.baseUrl}/docs/`);
      assert.equal(docsRes.status, 200);
      const docsHtml = await docsRes.text();
      assert.ok(docsHtml.toLowerCase().includes('swagger'));

      // Missing auth returns consistent error envelope
      const unauth = await httpJson(`${ts.baseUrl}/api/orders`, {
        method: 'POST',
        body: {},
      });
      assert.equal(unauth.status, 401);
      assert.equal(unauth.json.error.code, 'AUTH_REQUIRED');
      assert.ok(unauth.json.error.request_id);

      // Register & login flow
      const reg = await httpJson(`${ts.baseUrl}/api/auth/register`, {
        body: {
          email: 'alice@example.com',
          password: 'password123',
          name: 'Alice',
          role: 'customer',
        },
      });
      assert.equal(reg.status, 201);
      assert.ok(reg.json.token);

      const login = await httpJson(`${ts.baseUrl}/api/auth/login`, {
        body: { email: 'alice@example.com', password: 'password123' },
      });
      assert.equal(login.status, 200);
      assert.ok(login.json.token);

      // Role forbidden: customer cannot ping rider location
      const forbidden = await httpJson(`${ts.baseUrl}/api/riders/rid_fake/location`, {
        token: login.json.token,
        body: { lat: 28.6, lng: 77.2 },
      });
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.json.error.code, 'FORBIDDEN_ROLE');

      // Validation error on bad coords
      const actors = await httpJson(`${ts.baseUrl}/api/eval/actors`, {
        body: { riders: 1, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2 },
      });
      assert.equal(actors.status, 201);
      const rider = actors.json.riders[0];
      assert.equal(rider.capacity, 2);

      const badPing = await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { lat: 999, lng: 77.2 },
      });
      assert.equal(badPing.status, 400);
      assert.equal(badPing.json.error.code, 'VALIDATION_ERROR');
    } finally {
      await ts.close();
    }
  });

  it('M2 + M6: idempotent order creation, strict state machine, and signed payment webhook', async () => {
    const ts = await startTestServer();
    try {
      const actors = await httpJson(`${ts.baseUrl}/api/eval/actors`, {
        body: { riders: 1, restaurants: 1, customers: 2, near: NEAR, rider_capacity: 2 },
      });
      const rest = actors.json.restaurants[0];
      const cust1 = actors.json.customers[0];
      const cust2 = actors.json.customers[1];

      const orderPayload = {
        restaurant_id: rest.id,
        items: [{ name: 'Paneer Roll', quantity: 2, price: 8.5 }],
        dropoff: { lat: 28.62, lng: 77.215 },
      };

      // Missing Idempotency-Key rejected
      const noKey = await httpJson(`${ts.baseUrl}/api/orders`, {
        token: cust1.token,
        body: orderPayload,
      });
      assert.equal(noKey.status, 400);
      assert.equal(noKey.json.error.code, 'MISSING_IDEMPOTENCY_KEY');

      // First creation succeeds
      const create1 = await httpJson(`${ts.baseUrl}/api/orders`, {
        token: cust1.token,
        headers: { 'Idempotency-Key': 'idem-key-1' },
        body: orderPayload,
      });
      assert.equal(create1.status, 201);
      assert.ok(create1.json.id);
      assert.equal(create1.json.status, 'PLACED');
      assert.ok(create1.json.total > 17);

      // Exact retry returns SAME order (no duplicate)
      const create2 = await httpJson(`${ts.baseUrl}/api/orders`, {
        token: cust1.token,
        headers: { 'Idempotency-Key': 'idem-key-1' },
        body: orderPayload,
      });
      assert.equal(create2.json.id, create1.json.id);
      assert.equal(create2.headers.get('idempotent-replayed'), 'true');

      // Same Idempotency-Key with different payload rejected (409)
      const conflictKey = await httpJson(`${ts.baseUrl}/api/orders`, {
        token: cust1.token,
        headers: { 'Idempotency-Key': 'idem-key-1' },
        body: {
          ...orderPayload,
          items: [{ name: 'Different Dish', quantity: 1, price: 5 }],
        },
      });
      assert.equal(conflictKey.status, 409);
      assert.equal(conflictKey.json.error.code, 'IDEMPOTENCY_CONFLICT');

      // Other customer cannot view order
      const otherView = await httpJson(`${ts.baseUrl}/api/orders/${create1.json.id}`, {
        token: cust2.token,
      });
      assert.equal(otherView.status, 403);

      // Cannot accept order BEFORE payment succeeds
      const acceptUnpaid = await httpJson(`${ts.baseUrl}/api/orders/${create1.json.id}/status`, {
        token: rest.token,
        body: { status: 'ACCEPTED' },
      });
      assert.equal(acceptUnpaid.status, 409);
      assert.equal(acceptUnpaid.json.error.code, 'PAYMENT_REQUIRED');

      // Illegal skip PLACED -> DELIVERED rejected
      const skip = await httpJson(`${ts.baseUrl}/api/orders/${create1.json.id}/status`, {
        token: rest.token,
        body: { status: 'DELIVERED' },
      });
      assert.equal(skip.status, 409);
      assert.equal(skip.json.error.code, 'INVALID_TRANSITION');

      // Payment webhook security checks
      const webhookPayload = JSON.stringify({
        id: 'evt_pay_test_1',
        type: 'payment.succeeded',
        data: { order_id: create1.json.id, amount: create1.json.total },
      });

      // Forged signature rejected
      const forged = await httpJson(`${ts.baseUrl}/api/payments/webhook`, {
        rawBody: webhookPayload,
        headers: { 'X-Signature': signWebhook('wrong_secret', webhookPayload) },
      });
      assert.equal(forged.status, 401);
      assert.equal(forged.json.error.code, 'INVALID_WEBHOOK_SIGNATURE');

      // Tampered body rejected
      const tampered = await httpJson(`${ts.baseUrl}/api/payments/webhook`, {
        rawBody: webhookPayload.replace('evt_pay_test_1', 'evt_pay_tampered'),
        headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', webhookPayload) },
      });
      assert.equal(tampered.status, 401);

      // Expired timestamp replay rejected
      const oldTs = Math.floor(Date.now() / 1000) - 600;
      const replayedOld = await httpJson(`${ts.baseUrl}/api/payments/webhook`, {
        rawBody: webhookPayload,
        headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', webhookPayload, oldTs) },
      });
      assert.equal(replayedOld.status, 401);
      assert.equal(replayedOld.json.error.code, 'WEBHOOK_TIMESTAMP_EXPIRED');

      // Amount mismatch rejected
      const badAmountPayload = JSON.stringify({
        id: 'evt_bad_amt',
        type: 'payment.succeeded',
        data: { order_id: create1.json.id, amount: 0.01 },
      });
      const badAmount = await httpJson(`${ts.baseUrl}/api/payments/webhook`, {
        rawBody: badAmountPayload,
        headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', badAmountPayload) },
      });
      assert.equal(badAmount.status, 400);
      assert.equal(badAmount.json.error.code, 'PAYMENT_AMOUNT_MISMATCH');

      // Valid signed webhook succeeds & moves order to ACCEPTED
      const validHook = await httpJson(`${ts.baseUrl}/api/payments/webhook`, {
        rawBody: webhookPayload,
        headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', webhookPayload) },
      });
      assert.equal(validHook.status, 200);
      assert.equal(validHook.json.duplicate, false);
      assert.equal(validHook.json.order_status, 'ACCEPTED');

      // Duplicate webhook event id is idempotent (no double mutation)
      const dupHook = await httpJson(`${ts.baseUrl}/api/payments/webhook`, {
        rawBody: webhookPayload,
        headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', webhookPayload) },
      });
      assert.equal(dupHook.status, 200);
      assert.equal(dupHook.json.duplicate, true);

      // Restaurant calling ACCEPTED after webhook auto-accept succeeds idempotently
      const reAccept = await httpJson(`${ts.baseUrl}/api/orders/${create1.json.id}/status`, {
        token: rest.token,
        body: { status: 'ACCEPTED' },
      });
      assert.equal(reAccept.status, 200);
      assert.equal(reAccept.json.status, 'ACCEPTED');

      // Cancellation works before pickup on a fresh order
      const cOrder = await httpJson(`${ts.baseUrl}/api/orders`, {
        token: cust1.token,
        headers: { 'Idempotency-Key': 'idem-cancel-1' },
        body: orderPayload,
      });
      const cancelRes = await httpJson(`${ts.baseUrl}/api/orders/${cOrder.json.id}/status`, {
        token: cust1.token,
        body: { status: 'CANCELLED', reason: 'Changed mind' },
      });
      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.json.status, 'CANCELLED');

      // Terminal state CANCELLED -> ACCEPTED rejected
      const afterCancel = await httpJson(`${ts.baseUrl}/api/orders/${cOrder.json.id}/status`, {
        token: rest.token,
        body: { status: 'ACCEPTED' },
      });
      assert.equal(afterCancel.status, 409);
      assert.equal(afterCancel.json.error.code, 'INVALID_TRANSITION');
    } finally {
      await ts.close();
    }
  });

  it('M3: spatial location store returns nearest online riders and marks silent riders offline after 60s', async () => {
    const ts = await startTestServer({ riderOfflineAfterMs: 60_000 });
    try {
      const actors = await httpJson(`${ts.baseUrl}/api/eval/actors`, {
        body: { riders: 3, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2 },
      });
      const [r1, r2, r3] = actors.json.riders;

      const nowMs = Date.now();
      // r1: very close, fresh
      ts.tomato.locationStore.recordPing(r1.id, NEAR.lat + 0.001, NEAR.lng, { timestampMs: nowMs });
      // r2: slightly further, fresh
      ts.tomato.locationStore.recordPing(r2.id, NEAR.lat + 0.005, NEAR.lng, { timestampMs: nowMs });
      // r3: right on top of restaurant, BUT silent for 65 seconds (offline!)
      ts.tomato.locationStore.recordPing(r3.id, NEAR.lat, NEAR.lng, { timestampMs: nowMs - 65_000 });

      const nearby = ts.tomato.locationStore.findNearby(NEAR.lat, NEAR.lng, 5);
      assert.equal(nearby.length, 2);
      assert.equal(nearby[0].rider_id, r1.id);
      assert.equal(nearby[1].rider_id, r2.id);

      const offlined = ts.tomato.locationStore.sweepStaleRiders(nowMs);
      assert.ok(offlined.includes(r3.id) || ts.tomato.locationStore.getRiderLocation(r3.id)?.is_online === false);
    } finally {
      await ts.close();
    }
  });

  it('M5: SSE live tracking streams status, assignment, rider locations, and decreasing ETA', async () => {
    const ts = await startTestServer();
    const controller = new AbortController();

    // Fail at the exact step that breaks, with the server's response in the message
    const expectOk = (step: string, res: { status: number; json: unknown }) => {
      assert.ok(res.status < 300, `${step} failed: ${res.status} ${JSON.stringify(res.json)}`);
    };

    try {
      const actors = await httpJson(`${ts.baseUrl}/api/eval/actors`, {
        body: { riders: 1, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2 },
      });
      const rest = actors.json.restaurants[0];
      const cust = actors.json.customers[0];
      const rider = actors.json.riders[0];

      // Position rider 2km south of restaurant
      expectOk('first ping', await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { lat: NEAR.lat - 0.02, lng: NEAR.lng },
      }));

      const orderRes = await httpJson(`${ts.baseUrl}/api/orders`, {
        token: cust.token,
        headers: { 'Idempotency-Key': 'sse-order-1' },
        body: {
          restaurant_id: rest.id,
          items: [{ name: 'Biryani', quantity: 1, price: 14 }],
          dropoff: { lat: NEAR.lat + 0.03, lng: NEAR.lng },
        },
      });
      expectOk('create order', orderRes);
      const orderId = orderRes.json.id;

      // Connect SSE stream
      const sseRes = await fetch(`${ts.baseUrl}/api/orders/${orderId}/track`, {
        headers: { Authorization: `Bearer ${cust.token}` },
        signal: controller.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get('content-type')?.includes('text/event-stream'));

      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      const receivedEvents: Array<{ event: string; data: any }> = [];

      const pump = (async () => {
        let buffer = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() || '';
          for (const block of blocks) {
            const eventMatch = block.match(/^event:\s*(.+)$/m);
            const dataMatch = block.match(/^data:\s*(.+)$/m);
            if (eventMatch && dataMatch) {
              receivedEvents.push({
                event: eventMatch[1].trim(),
                data: JSON.parse(dataMatch[1]),
              });
            }
          }
        }
      })().catch(() => undefined);

      // Pay & mark READY -> async dispatch -> rider accepts -> rider moves closer -> PICKED_UP -> DELIVERED
      const hookBody = JSON.stringify({
        id: 'evt_sse_pay_1',
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: orderRes.json.total },
      });
      expectOk('payment webhook', await httpJson(`${ts.baseUrl}/api/payments/webhook`, {
        rawBody: hookBody,
        headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', hookBody) },
      }));
      expectOk('mark READY', await httpJson(`${ts.baseUrl}/api/orders/${orderId}/status`, {
        token: rest.token,
        body: { status: 'READY' },
      }));

      const offer = await waitFor(async () => {
        const res = await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/offers`, {
          token: rider.token,
        });
        return res.json?.offers?.find((o: any) => o.order_id === orderId) || null;
      });

      expectOk('accept offer', await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
        method: 'POST',
        token: rider.token,
        body: {},
      }));

      // Rider pings moving closer to pickup, then picks up, then moves closer to dropoff
      expectOk('ping at pickup', await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { lat: NEAR.lat, lng: NEAR.lng },
      }));
      expectOk('mark PICKED_UP', await httpJson(`${ts.baseUrl}/api/orders/${orderId}/status`, {
        token: rider.token,
        body: { status: 'PICKED_UP' },
      }));
      expectOk('ping midway', await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { lat: NEAR.lat + 0.015, lng: NEAR.lng },
      }));
      expectOk('ping near dropoff', await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { lat: NEAR.lat + 0.028, lng: NEAR.lng },
      }));

      // Cannot cancel after PICKED_UP
      const cancelLate = await httpJson(`${ts.baseUrl}/api/orders/${orderId}/status`, {
        token: cust.token,
        body: { status: 'CANCELLED' },
      });
      assert.equal(cancelLate.status, 409);

      try {
        await waitFor(() =>
          receivedEvents.filter((e) => e.event === 'rider.location').length >= 3
        );
      } catch (err) {
        assert.fail(`${err}. Events received: ${receivedEvents.map((e) => e.event).join(', ')}`);
      }

      controller.abort();
      await pump;

      const eventNames = new Set(receivedEvents.map((e) => e.event));
      assert.ok(eventNames.has('snapshot'));
      assert.ok(eventNames.has('order.status'));
      assert.ok(eventNames.has('order.assigned'));
      assert.ok(eventNames.has('rider.location'));
      assert.ok(eventNames.has('eta.update'));

      const locEtas = receivedEvents
        .filter((e) => e.event === 'rider.location')
        .map((e) => e.data.data.eta.eta_seconds);
      assert.ok(locEtas[locEtas.length - 1] < locEtas[0], `Expected ETA to decrease: ${locEtas}`);
    } finally {
      controller.abort();
      await ts.close();
    }
  });

  it('M7: AI support gives grounded tool-call answers and never invents status for missing orders', async () => {
    const ts = await startTestServer();
    try {
      const actors = await httpJson(`${ts.baseUrl}/api/eval/actors`, {
        body: { riders: 1, restaurants: 1, customers: 2, near: NEAR, rider_capacity: 2 },
      });
      const rest = actors.json.restaurants[0];
      const cust1 = actors.json.customers[0];
      const cust2 = actors.json.customers[1];

      const orderRes = await httpJson(`${ts.baseUrl}/api/orders`, {
        token: cust1.token,
        headers: { 'Idempotency-Key': 'ai-order-1' },
        body: {
          restaurant_id: rest.id,
          items: [{ name: 'Dosa', quantity: 1, price: 9 }],
          dropoff: { lat: 28.62, lng: 77.215 },
        },
      });
      const orderId = orderRes.json.id;

      // Backdate order so delay classification triggers PAYMENT_PENDING
      ts.tomato.db.db
        .prepare('UPDATE orders SET created_at = ? WHERE id = ?')
        .run(Date.now() - 180_000, orderId);

      const ask = await httpJson(`${ts.baseUrl}/api/support/ask`, {
        token: cust1.token,
        body: { order_id: orderId, question: 'Where is my order and why is it late?' },
      });
      assert.equal(ask.status, 200);
      assert.equal(ask.json.grounded, true);
      assert.equal(ask.json.order_status, 'PLACED');
      assert.equal(ask.json.is_late, true);
      assert.ok(ask.json.tool_calls.some((t: any) => t.tool === 'get_order'));
      assert.ok(ask.json.tool_calls.some((t: any) => t.tool === 'classify_delay'));
      assert.ok(ask.json.delay_reasons.some((r: any) => r.code === 'PAYMENT_PENDING'));
      assert.ok(ask.json.answer.includes('PLACED'));

      // Missing order never hallucinates a status
      const missing = await httpJson(`${ts.baseUrl}/api/support/ask`, {
        token: cust1.token,
        body: { order_id: 'ord_does_not_exist', question: 'Where is my order?' },
      });
      assert.equal(missing.status, 200);
      assert.equal(missing.json.order_status, null);
      assert.ok(missing.json.answer.toLowerCase().includes('could not find'));

      // Customer cannot ask AI support about another customer's order
      const leakAttempt = await httpJson(`${ts.baseUrl}/api/support/ask`, {
        token: cust2.token,
        body: { order_id: orderId, question: 'Where is it?' },
      });
      assert.equal(leakAttempt.status, 403);

      // Ops delays endpoint returns recorded classifications
      const opsDelays = await httpJson(`${ts.baseUrl}/api/ops/delays`, {
        token: rest.token,
      });
      assert.equal(opsDelays.status, 200);
      assert.ok(opsDelays.json.counts_by_reason.PAYMENT_PENDING >= 1);
    } finally {
      await ts.close();
    }
  });

  it('Bonus: rate limiting returns 429 with X-RateLimit headers', async () => {
    const ts = await startTestServer({
      rateLimitEnabled: true,
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: 3,
      rateLimitLocationMaxRequests: 100,
    });
    try {
      const r1 = await httpJson(`${ts.baseUrl}/api/ops/metrics`);
      const r2 = await httpJson(`${ts.baseUrl}/api/ops/metrics`);
      const r3 = await httpJson(`${ts.baseUrl}/api/ops/metrics`);
      const r4 = await httpJson(`${ts.baseUrl}/api/ops/metrics`);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 200);
      assert.equal(r4.status, 429);
      assert.equal(r4.json.error.code, 'RATE_LIMIT_EXCEEDED');
      assert.ok(r4.headers.get('retry-after'));
    } finally {
      await ts.close();
    }
  });
});