import type { AppConfig } from '../config';
import type { AppDatabase } from '../db/database';
import { AppError } from '../lib/errors';
import type { LocationStore } from '../stores/locationStore';
import type { AuthUser, DelayClassificationRow, DispatchOfferRow, OrderEventRow, OrderRow } from '../types';
import type { EtaService } from './etaService';
import type { OrderService } from './orderService';
import type { SurgeService } from './surgeService';

export interface ToolCallTrace {
  tool: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

export interface DelayReason {
  code:
    | 'ON_TIME'
    | 'PAYMENT_PENDING'
    | 'RESTAURANT_PREP_DELAY'
    | 'NO_RIDER_AVAILABLE'
    | 'RIDER_OFFER_TIMEOUT'
    | 'RIDER_STALE_GPS'
    | 'PICKUP_DELAY'
    | 'TRANSIT_DELAY'
    | 'HIGH_DEMAND_SURGE'
    | 'CANCELLED';
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  summary: string;
  evidence: Record<string, unknown>;
}

export interface SupportAnswer {
  order_id: string | null;
  answer: string;
  order_status: string | null;
  is_late: boolean;
  delay_reasons: DelayReason[];
  eta_minutes: number | null;
  tool_calls: ToolCallTrace[];
  grounded: true;
  mode: 'deterministic_tools' | 'gemini_tools';
}

/**
 * Grounded AI Support & Ops Delay Classification Service (M7).
 *
 * Strictly executes live read-only tool calls against authoritative DB & location store
 * data before formulating an answer. Never invents statuses, ETAs, or rider positions.
 * Uses Gemini function calling when GEMINI_API_KEY is set, with deterministic tool-grounded
 * synthesis as guaranteed zero-hallucination fallback.
 */
export class SupportService {
  private readonly db: AppDatabase;
  private readonly orderService: OrderService;
  private readonly locationStore: LocationStore;
  private readonly etaService: EtaService;
  private readonly surgeService: SurgeService;
  private readonly config: AppConfig;

  constructor(
    db: AppDatabase,
    orderService: OrderService,
    locationStore: LocationStore,
    etaService: EtaService,
    surgeService: SurgeService,
    config: AppConfig
  ) {
    this.db = db;
    this.orderService = orderService;
    this.locationStore = locationStore;
    this.etaService = etaService;
    this.surgeService = surgeService;
    this.config = config;
  }

  public toolGetOrder(orderId: string): Record<string, unknown> | null {
    const row = this.orderService.getOrderRow(orderId);
    if (!row) return null;
    const eta = this.etaService.computeEta(row);
    return {
      order_id: row.id,
      status: row.status,
      payment_status: row.payment_status,
      rider_id: row.rider_id,
      restaurant_id: row.restaurant_id,
      total: row.total,
      surge_multiplier: row.surge_multiplier,
      prep_time_min: row.prep_time_min,
      created_at: new Date(row.created_at).toISOString(),
      accepted_at: row.accepted_at ? new Date(row.accepted_at).toISOString() : null,
      ready_at: row.ready_at ? new Date(row.ready_at).toISOString() : null,
      assigned_at: row.assigned_at ? new Date(row.assigned_at).toISOString() : null,
      picked_up_at: row.picked_up_at ? new Date(row.picked_up_at).toISOString() : null,
      delivered_at: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
      cancelled_at: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
      cancel_reason: row.cancel_reason,
      eta_minutes: eta.eta_minutes,
      eta_seconds: eta.eta_seconds,
      phase: eta.phase,
    };
  }

  public toolGetOrderEvents(orderId: string): Array<Record<string, unknown>> {
    const rows = this.orderService.getOrderEvents(orderId) as OrderEventRow[];
    return rows.map((e) => ({
      from: e.from_status,
      to: e.to_status,
      actor_role: e.actor_role,
      at: new Date(e.created_at).toISOString(),
      metadata: e.metadata_json ? JSON.parse(e.metadata_json) : null,
    }));
  }

  public toolGetDispatchHistory(orderId: string): Record<string, unknown> {
    const offers = this.db.db
      .prepare('SELECT * FROM dispatch_offers WHERE order_id = ? ORDER BY created_at ASC')
      .all(orderId) as unknown as DispatchOfferRow[];

    const counts = {
      total: offers.length,
      pending: offers.filter((o) => o.status === 'PENDING').length,
      accepted: offers.filter((o) => o.status === 'ACCEPTED').length,
      rejected: offers.filter((o) => o.status === 'REJECTED').length,
      expired: offers.filter((o) => o.status === 'EXPIRED').length,
    };

    return {
      counts,
      offers: offers.map((o) => ({
        offer_id: o.id,
        rider_id: o.rider_id,
        status: o.status,
        distance_km: o.distance_km,
        is_batched: o.is_batched === 1,
        created_at: new Date(o.created_at).toISOString(),
        expires_at: new Date(o.expires_at).toISOString(),
      })),
    };
  }

  public toolGetRiderStatus(riderId: string): Record<string, unknown> | null {
    const rider = this.db.db
      .prepare('SELECT id, name, status, capacity, active_orders, last_seen_at FROM riders WHERE id = ?')
      .get(riderId) as
      | {
          id: string;
          name: string;
          status: string;
          capacity: number;
          active_orders: number;
          last_seen_at: number | null;
        }
      | undefined;

    if (!rider) return null;
    const loc = this.locationStore.getRiderLocation(riderId);
    const silenceSec = loc ? Math.round((Date.now() - loc.last_seen_at) / 1000) : null;

    return {
      rider_id: rider.id,
      name: rider.name,
      db_status: rider.status,
      is_online: loc?.is_online ?? false,
      active_orders: rider.active_orders,
      capacity: rider.capacity,
      location: loc ? { lat: loc.lat, lng: loc.lng } : null,
      seconds_since_last_ping: silenceSec,
    };
  }

  /**
   * Classifies delay reasons from real database state and records classifications for ops analytics.
   */
  public classifyDelay(orderRow: OrderRow, now = Date.now(), persist = true): {
    isLate: boolean;
    reasons: DelayReason[];
  } {
    const reasons: DelayReason[] = [];
    const offers = this.db.db
      .prepare('SELECT * FROM dispatch_offers WHERE order_id = ? ORDER BY created_at ASC')
      .all(orderRow.id) as unknown as DispatchOfferRow[];
    const surge = this.surgeService.getSnapshot();

    if (orderRow.status === 'CANCELLED') {
      reasons.push({
        code: 'CANCELLED',
        severity: 'LOW',
        summary: orderRow.cancel_reason
          ? `Order was cancelled: ${orderRow.cancel_reason}`
          : 'Order was cancelled before delivery.',
        evidence: { cancelled_at: orderRow.cancelled_at ? new Date(orderRow.cancelled_at).toISOString() : null },
      });
      return { isLate: false, reasons };
    }

    if (orderRow.status === 'PLACED' && orderRow.payment_status !== 'SUCCEEDED') {
      const waitSec = Math.round((now - orderRow.created_at) / 1000);
      if (waitSec > 60) {
        reasons.push({
          code: 'PAYMENT_PENDING',
          severity: waitSec > 300 ? 'HIGH' : 'MEDIUM',
          summary: `Payment confirmation has not succeeded yet (${waitSec}s since order creation).`,
          evidence: { payment_status: orderRow.payment_status, wait_seconds: waitSec },
        });
      }
    }

    if (orderRow.status === 'ACCEPTED' && orderRow.accepted_at) {
      const prepElapsedMin = (now - orderRow.accepted_at) / 60_000;
      const thresholdMin = Math.max(orderRow.prep_time_min + 2, 10);
      if (prepElapsedMin > thresholdMin) {
        reasons.push({
          code: 'RESTAURANT_PREP_DELAY',
          severity: prepElapsedMin > thresholdMin + 10 ? 'HIGH' : 'MEDIUM',
          summary: `Restaurant preparation is taking ${Math.round(prepElapsedMin)} min (expected ~${orderRow.prep_time_min} min).`,
          evidence: {
            prep_elapsed_min: Math.round(prepElapsedMin * 10) / 10,
            expected_prep_min: orderRow.prep_time_min,
          },
        });
      }
    }

    const expiredOrRejected = offers.filter((o) => o.status === 'EXPIRED' || o.status === 'REJECTED');
    if (expiredOrRejected.length > 0) {
      reasons.push({
        code: 'RIDER_OFFER_TIMEOUT',
        severity: expiredOrRejected.length >= 2 ? 'HIGH' : 'MEDIUM',
        summary: `${expiredOrRejected.length} rider dispatch offer(s) expired or were declined before assignment.`,
        evidence: {
          expired_count: offers.filter((o) => o.status === 'EXPIRED').length,
          rejected_count: offers.filter((o) => o.status === 'REJECTED').length,
        },
      });
    }

    if (orderRow.status === 'READY' && !orderRow.rider_id && orderRow.ready_at) {
      const waitSec = Math.round((now - orderRow.ready_at) / 1000);
      if (waitSec >= 30) {
        reasons.push({
          code: 'NO_RIDER_AVAILABLE',
          severity: waitSec > 180 ? 'HIGH' : 'MEDIUM',
          summary: `Order has been READY for ${waitSec}s while awaiting an available rider.`,
          evidence: { waiting_seconds: waitSec, offers_sent: offers.length },
        });
      }
    }

    if (orderRow.rider_id && (orderRow.status === 'READY' || orderRow.status === 'PICKED_UP')) {
      const loc = this.locationStore.getRiderLocation(orderRow.rider_id);
      const silenceSec = loc ? Math.round((now - loc.last_seen_at) / 1000) : null;
      if (!loc || !loc.is_online) {
        reasons.push({
          code: 'RIDER_STALE_GPS',
          severity: 'HIGH',
          summary:
            silenceSec !== null
              ? `Assigned rider's GPS has been silent for ${silenceSec}s (offline threshold: ${Math.round(
                  this.config.riderOfflineAfterMs / 1000
                )}s).`
              : 'No recent GPS ping received from the assigned rider.',
          evidence: { rider_id: orderRow.rider_id, silence_seconds: silenceSec },
        });
      }
    }

    if (orderRow.status === 'READY' && orderRow.rider_id && orderRow.assigned_at) {
      const pickupWaitMin = (now - orderRow.assigned_at) / 60_000;
      if (pickupWaitMin > 8) {
        reasons.push({
          code: 'PICKUP_DELAY',
          severity: pickupWaitMin > 15 ? 'HIGH' : 'MEDIUM',
          summary: `Rider was assigned ${Math.round(pickupWaitMin)} min ago and has not yet picked up the order.`,
          evidence: { pickup_wait_min: Math.round(pickupWaitMin * 10) / 10 },
        });
      }
    }

    if (orderRow.status === 'PICKED_UP' && orderRow.picked_up_at) {
      const transitMin = (now - orderRow.picked_up_at) / 60_000;
      if (transitMin > 25) {
        reasons.push({
          code: 'TRANSIT_DELAY',
          severity: transitMin > 40 ? 'HIGH' : 'MEDIUM',
          summary: `Order has been in transit for ${Math.round(transitMin)} min.`,
          evidence: { transit_min: Math.round(transitMin * 10) / 10 },
        });
      }
    }

    if (surge.multiplier > 1.3 || orderRow.surge_multiplier > 1.3) {
      reasons.push({
        code: 'HIGH_DEMAND_SURGE',
        severity: surge.multiplier >= 1.8 ? 'HIGH' : 'LOW',
        summary: `Active high demand in the city (surge multiplier ${Math.max(
          surge.multiplier,
          orderRow.surge_multiplier
        ).toFixed(2)}x) is slowing rider availability.`,
        evidence: {
          current_surge: surge.multiplier,
          order_surge: orderRow.surge_multiplier,
          online_riders: surge.online_riders,
        },
      });
    }

    const isLate = reasons.some((r) => r.code !== 'ON_TIME' && r.code !== 'CANCELLED');

    if (!isLate) {
      reasons.push({
        code: 'ON_TIME',
        severity: 'LOW',
        summary: 'Order is progressing normally with no detected delays.',
        evidence: { status: orderRow.status },
      });
    }

    if (persist && isLate) {
      const insertStmt = this.db.db.prepare(
        `INSERT INTO delay_classifications (order_id, reason_code, severity, summary, evidence_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const r of reasons) {
        insertStmt.run(orderRow.id, r.code, r.severity, r.summary, JSON.stringify(r.evidence), now);
      }
    }

    return { isLate, reasons };
  }

  public async ask(
    user: AuthUser,
    question: string,
    orderId?: string
  ): Promise<SupportAnswer> {
    const toolCalls: ToolCallTrace[] = [];

    // Try extracting order ID from question text if not explicitly passed
    const resolvedOrderId =
      orderId ||
      (question.match(/ord_[a-zA-Z0-9]+/)?.[0] ?? undefined);

    if (!resolvedOrderId) {
      // Fallback: pick caller's most recent order
      const recent = this.orderService.listOrders(user, undefined, 1)[0];
      if (!recent) {
        return {
          order_id: null,
          answer:
            'I could not find an order associated with your request. Please provide a valid order ID so I can check live order data.',
          order_status: null,
          is_late: false,
          delay_reasons: [],
          eta_minutes: null,
          tool_calls: [],
          grounded: true,
          mode: 'deterministic_tools',
        };
      }
      return this.ask(user, question, recent.id);
    }

    // Tool 1: get_order
    const orderRow = this.orderService.getOrderRow(resolvedOrderId);
    if (!orderRow) {
      toolCalls.push({
        tool: 'get_order',
        args: { order_id: resolvedOrderId },
        result: { found: false },
      });
      return {
        order_id: resolvedOrderId,
        answer: `I checked our order database and could not find any order with ID '${resolvedOrderId}'. I will not guess or invent a status for it.`,
        order_status: null,
        is_late: false,
        delay_reasons: [],
        eta_minutes: null,
        tool_calls: toolCalls,
        grounded: true,
        mode: 'deterministic_tools',
      };
    }

    // Authorization check so customers cannot inspect other customers' orders via AI support
    this.orderService.assertCanViewOrder(orderRow, user);

    const orderSnapshot = this.toolGetOrder(resolvedOrderId)!;
    toolCalls.push({
      tool: 'get_order',
      args: { order_id: resolvedOrderId },
      result: orderSnapshot,
    });

    // Tool 2: get_order_events
    const events = this.toolGetOrderEvents(resolvedOrderId);
    toolCalls.push({
      tool: 'get_order_events',
      args: { order_id: resolvedOrderId },
      result: { event_count: events.length, events: events.slice(-6) },
    });

    // Tool 3: get_dispatch_history
    const dispatchHistory = this.toolGetDispatchHistory(resolvedOrderId);
    toolCalls.push({
      tool: 'get_dispatch_history',
      args: { order_id: resolvedOrderId },
      result: dispatchHistory,
    });

    // Tool 4: get_rider_live_status (when assigned)
    let riderStatus: Record<string, unknown> | null = null;
    if (orderRow.rider_id) {
      riderStatus = this.toolGetRiderStatus(orderRow.rider_id);
      toolCalls.push({
        tool: 'get_rider_live_status',
        args: { rider_id: orderRow.rider_id },
        result: riderStatus ?? { found: false },
      });
    }

    // Tool 5: classify_delay
    const delayInfo = this.classifyDelay(orderRow, Date.now(), true);
    toolCalls.push({
      tool: 'classify_delay',
      args: { order_id: resolvedOrderId },
      result: { is_late: delayInfo.isLate, reasons: delayInfo.reasons },
    });

    let answer = this.composeGroundedAnswer(question, orderSnapshot, riderStatus, delayInfo);
    let mode: SupportAnswer['mode'] = 'deterministic_tools';

    // Optional Gemini synthesis strictly grounded in tool outputs
    if (this.config.geminiApiKey) {
      try {
        const geminiText = await this.synthesizeWithGemini(question, toolCalls);
        if (geminiText) {
          answer = geminiText;
          mode = 'gemini_tools';
        }
      } catch {
        // Silently retain deterministic grounded answer on external API failure
      }
    }

    this.db.db
      .prepare(
        `INSERT INTO support_logs (order_id, user_id, question, answer, tool_calls_json, mode, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        resolvedOrderId,
        user.id,
        question,
        answer,
        JSON.stringify(toolCalls),
        mode,
        Date.now()
      );

    return {
      order_id: resolvedOrderId,
      answer,
      order_status: String(orderSnapshot.status),
      is_late: delayInfo.isLate,
      delay_reasons: delayInfo.reasons,
      eta_minutes:
        typeof orderSnapshot.eta_minutes === 'number' ? orderSnapshot.eta_minutes : null,
      tool_calls: toolCalls,
      grounded: true,
      mode,
    };
  }

  private composeGroundedAnswer(
    question: string,
    order: Record<string, unknown>,
    rider: Record<string, unknown> | null,
    delay: { isLate: boolean; reasons: DelayReason[] }
  ): string {
    const q = question.toLowerCase();
    const orderId = String(order.order_id);
    const status = String(order.status);
    const etaMin = order.eta_minutes as number | null;
    const parts: string[] = [];

    if (status === 'DELIVERED') {
      parts.push(
        `Order ${orderId} is currently DELIVERED (delivered at ${order.delivered_at ?? 'recorded time'}).`
      );
    } else if (status === 'CANCELLED') {
      parts.push(
        `Order ${orderId} is CANCELLED${order.cancel_reason ? ` (reason: ${order.cancel_reason})` : ''}.`
      );
    } else if (status === 'PICKED_UP') {
      parts.push(
        `Order ${orderId} is currently PICKED_UP and on the way to you.`
      );
    } else if (status === 'READY' && rider) {
      parts.push(
        `Order ${orderId} is READY at the restaurant and assigned to rider ${rider.rider_id} (heading to pickup).`
      );
    } else if (status === 'READY') {
      parts.push(
        `Order ${orderId} is READY at the restaurant and waiting for a rider to accept dispatch.`
      );
    } else if (status === 'ACCEPTED') {
      parts.push(
        `Order ${orderId} is ACCEPTED and being prepared by the restaurant.`
      );
    } else {
      parts.push(
        `Order ${orderId} is currently PLACED (payment status: ${order.payment_status}).`
      );
    }

    if (rider && status !== 'DELIVERED' && status !== 'CANCELLED') {
      const onlineText = rider.is_online ? 'online' : 'offline/stale';
      const pingText =
        typeof rider.seconds_since_last_ping === 'number'
          ? ` (last GPS ping ${rider.seconds_since_last_ping}s ago)`
          : '';
      parts.push(`Assigned rider ${rider.rider_id} is ${onlineText}${pingText}.`);
    }

    if (etaMin !== null && status !== 'DELIVERED' && status !== 'CANCELLED') {
      parts.push(`Current estimated arrival (ETA): ~${etaMin} minute(s).`);
    }

    const asksWhyLate =
      q.includes('late') || q.includes('delay') || q.includes('why') || q.includes('slow') || q.includes('taking');
    if (delay.isLate) {
      const summaries = delay.reasons.map((r) => `[${r.code}] ${r.summary}`).join(' ');
      parts.push(`Delay analysis: ${summaries}`);
    } else if (asksWhyLate && status !== 'DELIVERED' && status !== 'CANCELLED') {
      parts.push('No abnormal delays are detected right now; the order is progressing on time.');
    }

    return parts.join(' ');
  }

  private async synthesizeWithGemini(
    question: string,
    toolCalls: ToolCallTrace[]
  ): Promise<string | null> {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${this.config.geminiModel}:generateContent?key=${this.config.geminiApiKey}`;
    const prompt = [
      'You are Tomato customer support.',
      'Answer the user ONLY using the exact JSON facts returned by the tool calls below.',
      'NEVER invent or change order statuses, ETAs, timestamps, or rider details.',
      'Keep the answer concise (2-4 sentences).',
      '',
      `Question: ${question}`,
      `Tool call results: ${JSON.stringify(toolCalls)}`,
    ].join('\n');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 250 },
        }),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
    } finally {
      clearTimeout(timeout);
    }
  }

  public getOpsDelaySummary(limit = 100): {
    counts_by_reason: Record<string, number>;
    recent: Array<{
      id: number;
      order_id: string;
      reason_code: string;
      severity: string;
      summary: string;
      evidence: Record<string, unknown>;
      created_at: string;
    }>;
  } {
    const rows = this.db.db
      .prepare('SELECT * FROM delay_classifications ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(500, limit))) as unknown as DelayClassificationRow[];

    const counts: Record<string, number> = {};
    const aggRows = this.db.db
      .prepare('SELECT reason_code, COUNT(*) AS cnt FROM delay_classifications GROUP BY reason_code')
      .all() as Array<{ reason_code: string; cnt: number }>;
    for (const r of aggRows) {
      counts[r.reason_code] = r.cnt;
    }

    return {
      counts_by_reason: counts,
      recent: rows.map((r) => ({
        id: r.id,
        order_id: r.order_id,
        reason_code: r.reason_code,
        severity: r.severity,
        summary: r.summary,
        evidence: JSON.parse(r.evidence_json) as Record<string, unknown>,
        created_at: new Date(r.created_at).toISOString(),
      })),
    };
  }
}
