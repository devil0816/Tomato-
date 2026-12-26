import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { httpJson, signWebhook, startTestServer, waitFor } from './helpers';

const NEAR = { lat: 28.6139, lng: 77.209 };

// Accept is a POST route, so the method and body must be sent explicitly
function acceptOffer(baseUrl: string, riderId: string, offerId: string, token: string) {
  return httpJson(`${baseUrl}/api/riders/${riderId}/offers/${offerId}/accept`, {
    method: 'POST',
    token,
    body: {},
  });
}

async function createAndReadyOrder(
  baseUrl: string,
  custToken: string,
  restId: string,
  restToken: string,
  key: string,
  dropoff = { lat: 28.622, lng: 77.218 }
) {
  const orderRes = await httpJson(`${baseUrl}/api/orders`, {
    token: custToken,
    headers: { 'Idempotency-Key': key },
    body: {
      restaurant_id: restId,
      items: [{ name: 'Burger', quantity: 1, price: 10 }],
      dropoff,
    },
  });
  assert.equal(orderRes.status, 201);
  const hook = JSON.stringify({
    id: `evt_${key}`,
    type: 'payment.succeeded',
    data: { order_id: orderRes.json.id, amount: orderRes.json.total },
  });
  const payRes = await httpJson(`${baseUrl}/api/payments/webhook`, {
    rawBody: hook,
    headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', hook) },
  });
  assert.equal(payRes.status, 200);

  const readyRes = await httpJson(`${baseUrl}/api/orders/${orderRes.json.id}/status`, {
    token: restToken,
    body: { status: 'READY' },
  });
  assert.equal(readyRes.status, 200);
  return orderRes.json;
}

describe('G1: Dispatch concurrency races, offer timeouts, late accepts & route batching', () => {
  it('assigns nearest rider and never double-assigns under parallel dispatch burst', async () => {
    const ts = await startTestServer({ offerTimeoutMs: 5000 });
    try {
      const actors = await httpJson(`${ts.baseUrl}/api/eval/actors`, {
        body: { riders: 10, restaurants: 1, customers: 10, near: NEAR, rider_capacity: 1 },
      });
      const rest = actors.json.restaurants[0];
      const riders = actors.json.riders;
      const customers = actors.json.customers;

      // Place 10 riders at increasing distances from restaurant
      for (let i = 0; i < riders.length; i++) {
        await httpJson(`${ts.baseUrl}/api/riders/${riders[i].id}/location`, {
          token: riders[i].token,
          body: { lat: NEAR.lat + i * 0.002, lng: NEAR.lng },
        });
      }

      // Fire 10 READY orders simultaneously
      const orders = await Promise.all(
        customers.map((c: any, idx: number) =>
          createAndReadyOrder(ts.baseUrl, c.token, rest.id, rest.token, `burst_${idx}`)
        )
      );

      // Trigger concurrent manual dispatch calls too, simulating multi-worker race
      await Promise.all(
        orders.flatMap((o) => [
          Promise.resolve().then(() => ts.tomato.dispatchService.dispatchOrder(o.id)),
          Promise.resolve().then(() => ts.tomato.dispatchService.dispatchOrder(o.id)),
        ])
      );

      // Every rider should receive at most 1 offer (capacity = 1), and all 10 orders get offered
      const seenOrders = new Set<string>();
      for (const r of riders) {
        const res = await waitFor(async () => {
          const out = await httpJson(`${ts.baseUrl}/api/riders/${r.id}/offers`, {
            token: r.token,
          });
          return out.json?.offers?.length > 0 ? out.json.offers : null;
        });
        assert.equal(res.length, 1, `Rider ${r.id} should only have 1 pending offer with capacity=1`);
        assert.ok(!seenOrders.has(res[0].order_id), 'Order offered to two riders!');
        seenOrders.add(res[0].order_id);

        // Fire 5 simultaneous accept requests on the same offer
        const accepts = await Promise.all(
          Array.from({ length: 5 }, () => acceptOffer(ts.baseUrl, r.id, res[0].offer_id, r.token))
        );
        assert.ok(
          accepts.every((a) => a.status === 200),
          `Accepts failed: ${JSON.stringify(accepts.map((a) => [a.status, a.json]))}`
        );
      }

      assert.equal(seenOrders.size, 10);

      // Verify zero double assignments and zero over-capacity riders in DB
      const metrics = await httpJson(`${ts.baseUrl}/api/ops/metrics`);
      assert.equal(metrics.json.invariants.double_assigned_orders, 0);
      assert.equal(metrics.json.invariants.over_capacity_riders, 0);
    } finally {
      await ts.close();
    }
  });

  it('rejects late accepts after offer timeout and automatically moves offer to the next nearest rider', async () => {
    const ts = await startTestServer({
      offerTimeoutMs: 250,
      offerSweepIntervalMs: 40,
      dispatchRetryIntervalMs: 100,
    });
    try {
      const actors = await httpJson(`${ts.baseUrl}/api/eval/actors`, {
        body: { riders: 2, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2 },
      });
      const rest = actors.json.restaurants[0];
      const cust = actors.json.customers[0];
      const [nearRider, secondRider] = actors.json.riders;

      // nearRider is closer than secondRider
      await httpJson(`${ts.baseUrl}/api/riders/${nearRider.id}/location`, {
        token: nearRider.token,
        body: { lat: NEAR.lat + 0.001, lng: NEAR.lng },
      });
      await httpJson(`${ts.baseUrl}/api/riders/${secondRider.id}/location`, {
        token: secondRider.token,
        body: { lat: NEAR.lat + 0.008, lng: NEAR.lng },
      });

      const order = await createAndReadyOrder(ts.baseUrl, cust.token, rest.id, rest.token, 'timeout_1');

      // Wait for offer to go to nearRider first
      const firstOffer = await waitFor(async () => {
        const res = await httpJson(`${ts.baseUrl}/api/riders/${nearRider.id}/offers`, {
          token: nearRider.token,
        });
        return res.json?.offers?.find((o: any) => o.order_id === order.id) || null;
      });

      // Wait for timeout expiry -> offer automatically re-dispatched to secondRider
      const secondOffer = await waitFor(
        async () => {
          const res = await httpJson(`${ts.baseUrl}/api/riders/${secondRider.id}/offers`, {
            token: secondRider.token,
          });
          return res.json?.offers?.find((o: any) => o.order_id === order.id) || null;
        },
        2000,
        30
      );

      assert.notEqual(firstOffer.offer_id, secondOffer.offer_id);

      // Late accept from nearRider MUST be rejected with 409 OFFER_EXPIRED
      const lateAccept = await acceptOffer(ts.baseUrl, nearRider.id, firstOffer.offer_id, nearRider.token);
      assert.equal(lateAccept.status, 409);
      assert.equal(lateAccept.json.error.code, 'OFFER_EXPIRED');

      // secondRider accepts successfully
      const okAccept = await acceptOffer(ts.baseUrl, secondRider.id, secondOffer.offer_id, secondRider.token);
      assert.equal(okAccept.status, 200, JSON.stringify(okAccept.json));
      assert.equal(okAccept.json.order.rider_id, secondRider.id);

      // Confirm order still assigned strictly to secondRider
      const finalOrder = await httpJson(`${ts.baseUrl}/api/orders/${order.id}`, {
        token: cust.token,
      });
      assert.equal(finalOrder.json.rider_id, secondRider.id);
    } finally {
      await ts.close();
    }
  });

  it('enforces rider capacity=2 and batches 2 compatible orders on the same route (Bonus)', async () => {
    const ts = await startTestServer({
      batchingEnabled: true,
      batchPickupRadiusKm: 1.0,
      batchDropoffDetourKm: 2.5,
    });
    try {
      const actors = await httpJson(`${ts.baseUrl}/api/eval/actors`, {
        body: { riders: 1, restaurants: 1, customers: 3, near: NEAR, rider_capacity: 2 },
      });
      const rest = actors.json.restaurants[0];
      const rider = actors.json.riders[0];
      const [c1, c2, c3] = actors.json.customers;

      await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { lat: NEAR.lat + 0.001, lng: NEAR.lng },
      });

      // Order 1 -> accepted by rider (load 1/2)
      const o1 = await createAndReadyOrder(
        ts.baseUrl,
        c1.token,
        rest.id,
        rest.token,
        'batch_1',
        { lat: 28.622, lng: 77.212 }
      );
      const offer1 = await waitFor(async () => {
        const res = await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/offers`, {
          token: rider.token,
        });
        return res.json?.offers?.find((o: any) => o.order_id === o1.id) || null;
      });
      const acc1 = await acceptOffer(ts.baseUrl, rider.id, offer1.offer_id, rider.token);
      assert.equal(acc1.status, 200, JSON.stringify(acc1.json));

      // Order 2 with nearby dropoff -> batched onto same rider (load 2/2)
      const o2 = await createAndReadyOrder(
        ts.baseUrl,
        c2.token,
        rest.id,
        rest.token,
        'batch_2',
        { lat: 28.624, lng: 77.214 }
      );
      const offer2 = await waitFor(async () => {
        const res = await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/offers`, {
          token: rider.token,
        });
        return res.json?.offers?.find((o: any) => o.order_id === o2.id) || null;
      });
      assert.equal(offer2.is_batched, true);
      assert.equal(offer2.paired_order_id, o1.id);

      const acc2 = await acceptOffer(ts.baseUrl, rider.id, offer2.offer_id, rider.token);
      assert.equal(acc2.status, 200, JSON.stringify(acc2.json));
      assert.ok(acc2.json.batch_group_id);

      // Order 3 MUST NOT be offered while rider is at capacity 2/2
      const o3 = await createAndReadyOrder(
        ts.baseUrl,
        c3.token,
        rest.id,
        rest.token,
        'batch_3',
        { lat: 28.623, lng: 77.213 }
      );
      await new Promise((r) => setTimeout(r, 150));
      const riderOffers = await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/offers`, {
        token: rider.token,
      });
      assert.equal(riderOffers.json.offers.length, 0);

      // Once order 1 is PICKED_UP & DELIVERED, rider drops to 1/2 and order 3 is dispatched automatically!
      for (const status of ['PICKED_UP', 'DELIVERED']) {
        const res = await httpJson(`${ts.baseUrl}/api/orders/${o1.id}/status`, {
          token: rider.token,
          body: { status },
        });
        assert.equal(res.status, 200, `${status} failed: ${JSON.stringify(res.json)}`);
      }

      const offer3 = await waitFor(async () => {
        const res = await httpJson(`${ts.baseUrl}/api/riders/${rider.id}/offers`, {
          token: rider.token,
        });
        return res.json?.offers?.find((o: any) => o.order_id === o3.id) || null;
      });
      assert.equal(offer3.order_id, o3.id);

      const metrics = await httpJson(`${ts.baseUrl}/api/ops/metrics`);
      assert.equal(metrics.json.invariants.over_capacity_riders, 0);
      assert.equal(metrics.json.invariants.double_assigned_orders, 0);
      assert.ok(metrics.json.dispatch.batched_assignments >= 1);
    } finally {
      await ts.close();
    }
  });

  it('DB rejects two riders claiming the same order in a direct race', async () => {
    const ts = await startTestServer();
    try {
      const actors = await httpJson(`${ts.baseUrl}/api/eval/actors`, {
        body: { riders: 2, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2 },
      });
      const rest = actors.json.restaurants[0];
      const cust = actors.json.customers[0];
      const [r1, r2] = actors.json.riders;

      const order = await createAndReadyOrder(ts.baseUrl, cust.token, rest.id, rest.token, 'race_db_1');

      // Directly attempt to insert a second PENDING offer for same order
      assert.throws(() => {
        ts.tomato.db.db
          .prepare(
            `INSERT INTO dispatch_offers (
               id, order_id, rider_id, status, distance_km, score, is_batched, radius_km, attempt_number, created_at, expires_at
             ) VALUES ('ofr_dup_1', ?, ?, 'PENDING', 0.1, 0.1, 0, 5, 1, ?, ?)`
          )
          .run(order.id, r1.id, Date.now(), Date.now() + 30_000);
        ts.tomato.db.db
          .prepare(
            `INSERT INTO dispatch_offers (
               id, order_id, rider_id, status, distance_km, score, is_batched, radius_km, attempt_number, created_at, expires_at
             ) VALUES ('ofr_dup_2', ?, ?, 'PENDING', 0.2, 0.2, 0, 5, 1, ?, ?)`
          )
          .run(order.id, r2.id, Date.now(), Date.now() + 30_000);
      }, /UNIQUE constraint failed/);
    } finally {
      await ts.close();
    }
  });
});