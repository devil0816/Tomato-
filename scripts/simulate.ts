/**
 * G2 Simulator Script for Tomato Dispatch Backend.
 *
 * Spawns 100 moving riders and 200 orders (configurable via --orders / --riders / --url),
 * runs real HTTP flows (eval actors -> location pings -> create order -> signed payment webhook
 * -> READY -> async dispatch -> poll & accept offers -> PICKED_UP -> DELIVERED),
 * and asserts zero double assignments and zero over-capacity riders.
 *
 * Usage:
 *   npm run simulate
 *   npx tsx scripts/simulate.ts --orders 300 --riders 100
 *   npx tsx scripts/simulate.ts --url http://localhost:3000 --orders 200 --riders 100
 */
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { createTomatoApp, type TomatoApp } from '../src/app';

function getArg(name: string, defaultVal: string): string {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return defaultVal;
}

const TOTAL_ORDERS = Number(getArg('orders', '200'));
const TOTAL_RIDERS = Number(getArg('riders', '100'));
const TOTAL_RESTAURANTS = Number(getArg('restaurants', '10'));
const RIDER_CAPACITY = Number(getArg('capacity', '2'));
const EXTERNAL_URL = getArg('url', '');
const WEBHOOK_SECRET = getArg('secret', process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test');
const BASE_LAT = 28.6139;
const BASE_LNG = 77.209;

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${rawBody}`, 'utf8').digest('hex');
  return `t=${t},v1=${v1}`;
}

async function api(
  baseUrl: string,
  path: string,
  opts: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown; rawBody?: string } = {}
) {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    headers['Content-Type'] = 'application/json';
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method || (body ? 'POST' : 'GET'),
    headers,
    body,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T, i: number) => Promise<void>) {
  let idx = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (idx < items.length) {
      const current = idx++;
      await fn(items[current], current);
    }
  });
  await Promise.all(workers);
}

async function main() {
  let embedded: TomatoApp | null = null;
  let server: Server | null = null;
  let baseUrl = EXTERNAL_URL;

  if (!baseUrl) {
    embedded = createTomatoApp({
      nodeEnv: 'test',
      dbPath: ':memory:',
      enableEvalHooks: true,
      paymentWebhookSecret: WEBHOOK_SECRET,
      rateLimitEnabled: false,
      offerSweepIntervalMs: 100,
      dispatchRetryIntervalMs: 250,
    });
    embedded.startWorkers();
    server = await new Promise<Server>((resolve) => {
      const s = embedded!.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to start embedded server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  const startedAt = Date.now();
  console.log(`\n🍅 Tomato Dispatch Simulator`);
  console.log(`   Target:      ${baseUrl}`);
  console.log(`   Riders:      ${TOTAL_RIDERS} (capacity=${RIDER_CAPACITY})`);
  console.log(`   Restaurants: ${TOTAL_RESTAURANTS}`);
  console.log(`   Orders:      ${TOTAL_ORDERS}\n`);

  // 1. Provision actors
  const actorsRes = await api(baseUrl, '/api/eval/actors', {
    body: {
      riders: TOTAL_RIDERS,
      restaurants: TOTAL_RESTAURANTS,
      customers: Math.min(50, TOTAL_ORDERS),
      near: { lat: BASE_LAT, lng: BASE_LNG },
      rider_capacity: RIDER_CAPACITY,
    },
  });
  if (actorsRes.status !== 201) {
    throw new Error(`Failed to create actors: ${JSON.stringify(actorsRes)}`);
  }
  const riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }> =
    actorsRes.json.riders.map((r: any, i: number) => ({
      ...r,
      lat: BASE_LAT + Math.sin(i * 1.7) * 0.02,
      lng: BASE_LNG + Math.cos(i * 1.7) * 0.02,
    }));
  const restaurants: Array<{ id: string; token: string }> = actorsRes.json.restaurants;
  const customers: Array<{ id: string; token: string }> = actorsRes.json.customers;

  // 2. Initial GPS pings for all riders
  await runPool(riders, 25, async (r) => {
    await api(baseUrl, `/api/riders/${r.id}/location`, {
      token: r.token,
      body: { lat: r.lat, lng: r.lng, speed_kmh: 26 },
    });
  });

  // Track rider lifecycle loop: move, poll offers, accept, pick up, deliver
  const riderAssignedOrderIds = new Map<string, Set<string>>();
  const orderAssignments = new Map<string, string[]>();
  const deliveredOrders = new Set<string>();
  let totalPings = riders.length;
  let stopRiders = false;
  const riderActiveOrders = new Map<string, Array<{ id: string; stage: 'TO_PICKUP' | 'TO_DROPOFF'; ticks: number }>>();

  let riderTickRunning = false;
  let currentTickPromise: Promise<void> = Promise.resolve();

  const runRiderTick = async () => {
    if (stopRiders || riderTickRunning) return;
    riderTickRunning = true;
    try {
      await runPool(riders, 25, async (r) => {
        if (stopRiders) return;
        // Move slightly across the city
        r.lat += (Math.random() - 0.5) * 0.002;
        r.lng += (Math.random() - 0.5) * 0.002;
        await api(baseUrl, `/api/riders/${r.id}/location`, {
          token: r.token,
          body: { lat: r.lat, lng: r.lng, speed_kmh: 25 },
        });
        totalPings++;

        // Poll and accept offers
        const offerRes = await api(baseUrl, `/api/riders/${r.id}/offers`, { token: r.token });
        const offers: Array<{ offer_id: string; order_id: string }> = offerRes.json?.offers || [];
        if (offerRes.status !== 200) console.error('offers err:', offerRes.status, offerRes.json);
        for (const offer of offers) {
          if (stopRiders) return;
          const acc = await api(baseUrl, `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            token: r.token,
          });
          if (acc.status === 200) {
            const list = orderAssignments.get(offer.order_id) || [];
            list.push(r.id);
            orderAssignments.set(offer.order_id, list);

            const rSet = riderAssignedOrderIds.get(r.id) || new Set();
            rSet.add(offer.order_id);
            riderAssignedOrderIds.set(r.id, rSet);

            const active = riderActiveOrders.get(r.id) || [];
            active.push({ id: offer.order_id, stage: 'TO_PICKUP', ticks: 0 });
            riderActiveOrders.set(r.id, active);
          }
        }

        // Advance assigned orders rapidly
        const active = riderActiveOrders.get(r.id) || [];
        const remaining: typeof active = [];
        for (const ord of active) {
          if (stopRiders) return;
          ord.ticks++;
          if (ord.stage === 'TO_PICKUP' && ord.ticks >= 1) {
            const pick = await api(baseUrl, `/api/orders/${ord.id}/status`, {
              token: r.token,
              body: { status: 'PICKED_UP' },
            });
            if (pick.status === 200) {
              ord.stage = 'TO_DROPOFF';
              ord.ticks = 0;
            }
            remaining.push(ord);
          } else if (ord.stage === 'TO_DROPOFF' && ord.ticks >= 1) {
            const del = await api(baseUrl, `/api/orders/${ord.id}/status`, {
              token: r.token,
              body: { status: 'DELIVERED' },
            });
            if (del.status === 200) {
              deliveredOrders.add(ord.id);
            } else {
              remaining.push(ord);
            }
          } else {
            remaining.push(ord);
          }
        }
        riderActiveOrders.set(r.id, remaining);
      });
    } finally {
      riderTickRunning = false;
    }
  };

  const riderLoop = setInterval(() => {
    if (!stopRiders && !riderTickRunning) {
      currentTickPromise = runRiderTick();
    }
  }, 150);

  // 3. Create, pay, and mark READY all orders concurrently
  const orderIds: string[] = [];
  const indices = Array.from({ length: TOTAL_ORDERS }, (_, i) => i);
  await runPool(indices, 20, async (i) => {
    const rest = restaurants[i % restaurants.length];
    const cust = customers[i % customers.length];
    const createRes = await api(baseUrl, '/api/orders', {
      token: cust.token,
      headers: { 'Idempotency-Key': `sim_${i}_${Date.now()}` },
      body: {
        restaurant_id: rest.id,
        items: [{ name: `Combo #${(i % 5) + 1}`, quantity: 1, price: 12 + (i % 7) }],
        dropoff: {
          lat: BASE_LAT + Math.sin(i * 0.9) * 0.025,
          lng: BASE_LNG + Math.cos(i * 0.9) * 0.025,
        },
      },
    });
    if (createRes.status !== 201) {
      throw new Error(`Order create failed at #${i}: ${JSON.stringify(createRes)}`);
    }
    const order = createRes.json;
    orderIds.push(order.id);

    const hookBody = JSON.stringify({
      id: `evt_sim_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const payRes = await api(baseUrl, '/api/payments/webhook', {
      rawBody: hookBody,
      headers: { 'X-Signature': signWebhook(hookBody) },
    });
    if (payRes.status !== 200) {
      throw new Error(`Webhook failed for ${order.id}: ${JSON.stringify(payRes)}`);
    }

    const readyRes = await api(baseUrl, `/api/orders/${order.id}/status`, {
      token: rest.token,
      body: { status: 'READY' },
    });
    if (readyRes.status !== 200) {
      throw new Error(`Mark READY failed for ${order.id}: ${JSON.stringify(readyRes)}`);
    }
  });

  // 4. Wait for all orders to be delivered (max 45s)
  const deadline = Date.now() + 45_000;
  while (deliveredOrders.size < TOTAL_ORDERS && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
  }
  stopRiders = true;
  clearInterval(riderLoop);
  await currentTickPromise;

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  const metrics = (await api(baseUrl, '/api/ops/metrics')).json;

  // Check client-side double-assignment invariant
  let clientDoubleAssigns = 0;
  for (const [, riderList] of orderAssignments.entries()) {
    if (riderList.length > 1) clientDoubleAssigns++;
  }

  console.log(`Simulation completed in ${elapsedSec}s`);
  console.log(`   Orders delivered:          ${deliveredOrders.size} / ${TOTAL_ORDERS}`);
  console.log(`   Location pings sent:       ${totalPings}`);
  console.log(`   Dispatch p50 / p95:        ${metrics.dispatch.latency.p50_ms}ms / ${metrics.dispatch.latency.p95_ms}ms`);
  console.log(`   Batched assignments:       ${metrics.dispatch.batched_assignments}`);
  console.log(`   Double assignments (DB):   ${metrics.invariants.double_assigned_orders}`);
  console.log(`   Double assignments (sim):  ${clientDoubleAssigns}`);
  console.log(`   Over-capacity riders (DB): ${metrics.invariants.over_capacity_riders}`);
  console.log(`   Peak surge level:          ${metrics.surge.multiplier}x (${metrics.surge.level})\n`);

  if (server && embedded) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    embedded.shutdown();
  }

  if (
    deliveredOrders.size < TOTAL_ORDERS ||
    metrics.invariants.double_assigned_orders > 0 ||
    clientDoubleAssigns > 0 ||
    metrics.invariants.over_capacity_riders > 0
  ) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
