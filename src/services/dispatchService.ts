import crypto from 'node:crypto';
import type { AppConfig } from '../config';
import type { AppDatabase } from '../db/database';
import { AppError } from '../lib/errors';
import { haversineKm, round2 } from '../lib/geo';
import type { Logger } from '../lib/logger';
import type { EventBus } from '../stores/eventBus';
import type { LocationStore } from '../stores/locationStore';
import type { AuthUser, DispatchOfferRow, OrderRow, PublicOrder, RiderRow } from '../types';
import type { OrderService } from './orderService';
import type { SurgeService } from './surgeService';

export interface ActiveOfferView {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: string;
  distance_km: number;
  score: number;
  radius_km: number;
  attempt_number: number;
  is_batched: boolean;
  paired_order_id: string | null;
  batch_detour_km: number | null;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  created_at: string;
  expires_at: string;
}

export interface DispatchAttemptResult {
  order_id: string;
  outcome: 'OFFER_CREATED' | 'ALREADY_ASSIGNED' | 'ALREADY_HAS_PENDING_OFFER' | 'NOT_READY' | 'NO_RIDER_AVAILABLE';
  offer?: DispatchOfferRow;
  reason?: string;
}

export class DispatchService {
  private readonly db: AppDatabase;
  private readonly locationStore: LocationStore;
  private readonly eventBus: EventBus;
  private readonly orderService: OrderService;
  private readonly surgeService: SurgeService;
  private readonly config: AppConfig;
  private readonly logger: Logger;

  public stats = {
    offersCreated: 0,
    offersAccepted: 0,
    offersRejected: 0,
    offersExpired: 0,
    lateAcceptsBlocked: 0,
    capacityConflictsBlocked: 0,
    doubleAssignBlocked: 0,
    batchedOffersCreated: 0,
    batchedAssignments: 0,
    dispatchLatenciesMs: [] as number[],
  };

  constructor(
    db: AppDatabase,
    locationStore: LocationStore,
    eventBus: EventBus,
    orderService: OrderService,
    surgeService: SurgeService,
    config: AppConfig,
    logger: Logger
  ) {
    this.db = db;
    this.locationStore = locationStore;
    this.eventBus = eventBus;
    this.orderService = orderService;
    this.surgeService = surgeService;
    this.config = config;
    this.logger = logger;
  }

  /**
   * Attempts to dispatch a READY, unassigned order to the nearest eligible online rider.
   * Uses expanding search radii, surge-aware scoring, and optional 2-order route batching.
   * Guaranteed concurrency-safe via BEGIN IMMEDIATE + partial unique index.
   */
  public dispatchOrder(orderId: string): DispatchAttemptResult {
    const now = Date.now();
    const surge = this.surgeService.getSnapshot();

    const txResult = this.db.transaction((): DispatchAttemptResult => {
      const order = this.db.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(orderId) as OrderRow | undefined;

      if (!order || order.status !== 'READY') {
        return { order_id: orderId, outcome: 'NOT_READY' };
      }

      if (order.rider_id) {
        return { order_id: orderId, outcome: 'ALREADY_ASSIGNED' };
      }

      const existingPending = this.db.db
        .prepare(`SELECT id FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING'`)
        .get(orderId) as { id: string } | undefined;

      if (existingPending) {
        return { order_id: orderId, outcome: 'ALREADY_HAS_PENDING_OFFER' };
      }

      // Riders who already rejected or timed out on this order
      const priorOfferRows = this.db.db
        .prepare(
          `SELECT rider_id, status, responded_at FROM dispatch_offers
           WHERE order_id = ? AND status IN ('REJECTED', 'EXPIRED')`
        )
        .all(orderId) as Array<{ rider_id: string; status: string; responded_at: number | null }>;

      const excludedRiders = new Set(priorOfferRows.map((r) => r.rider_id));
      const attemptNumber = priorOfferRows.length + 1;

      const radii = this.buildRadii();
      const cutoff = now - this.config.riderOfflineAfterMs;

      // Pre-load all riders with remaining capacity in ONE query (eliminates N+1 lookups)
      const eligibleRiderRows = this.db.db
        .prepare('SELECT * FROM riders WHERE active_orders < capacity')
        .all() as unknown as RiderRow[];

      if (eligibleRiderRows.length === 0) {
        return {
          order_id: orderId,
          outcome: 'NO_RIDER_AVAILABLE',
          reason: 'All riders are currently at maximum carrying capacity',
        };
      }

      const riderMap = new Map<string, RiderRow>();
      for (const r of eligibleRiderRows) {
        riderMap.set(r.id, r);
      }

      // Active pending offer counts per rider to spread concurrent dispatches fairly
      const pendingCounts = new Map<string, number>();
      const pendingRows = this.db.db
        .prepare(
          `SELECT rider_id, COUNT(*) AS cnt FROM dispatch_offers
           WHERE status = 'PENDING' AND expires_at > ?
           GROUP BY rider_id`
        )
        .all(now) as Array<{ rider_id: string; cnt: number }>;
      for (const p of pendingRows) {
        pendingCounts.set(p.rider_id, p.cnt);
      }

      // Fast short-circuit: check if ANY rider even has effective free capacity
      let anyFreeSlot = false;
      for (const r of eligibleRiderRows) {
        if (r.active_orders + (pendingCounts.get(r.id) ?? 0) < r.capacity) {
          anyFreeSlot = true;
          break;
        }
      }
      if (!anyFreeSlot) {
        return {
          order_id: orderId,
          outcome: 'NO_RIDER_AVAILABLE',
          reason: 'All riders are currently at capacity including pending offers',
        };
      }

      // Pre-load active orders for riders carrying 1 order (batch compatibility check)
      const activeOrdersByRider = new Map<string, OrderRow[]>();
      if (this.config.batchingEnabled) {
        const activeRows = this.db.db
          .prepare(`SELECT * FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY', 'PICKED_UP')`)
          .all() as unknown as OrderRow[];
        for (const ao of activeRows) {
          if (!ao.rider_id) continue;
          const list = activeOrdersByRider.get(ao.rider_id) || [];
          list.push(ao);
          activeOrdersByRider.set(ao.rider_id, list);
        }
      }

      interface CandidateSelection {
        rider: RiderRow;
        distanceKm: number;
        score: number;
        radiusKm: number;
        isBatched: boolean;
        pairedOrderId: string | null;
        batchDetourKm: number | null;
      }

      let chosen: CandidateSelection | null = null;

      const selectCandidate = (allowPreviouslyTried: boolean): CandidateSelection | null => {
        for (const radiusKm of radii) {
          const nearby = this.locationStore.findNearby(
            order.pickup_lat,
            order.pickup_lng,
            radiusKm,
            100
          );
          if (nearby.length === 0) continue;

          const candidateScores: CandidateSelection[] = [];

          for (const nr of nearby) {
            if (nr.last_seen_at <= cutoff) continue;
            if (!allowPreviouslyTried && excludedRiders.has(nr.rider_id)) continue;

            const rider = riderMap.get(nr.rider_id);
            if (!rider) continue;

            const pendingCnt = pendingCounts.get(rider.id) ?? 0;
            if (rider.active_orders + pendingCnt >= rider.capacity) continue;

            // Bonus: evaluate 2-order route batching when rider already carries 1 active order
            let isBatched = false;
            let pairedOrderId: string | null = null;
            let batchDetourKm: number | null = null;

            if (rider.active_orders > 0) {
              if (!this.config.batchingEnabled) continue;
              const existingList = activeOrdersByRider.get(rider.id) || [];
              const batchCheck = this.evaluateBatchCompatibility(existingList, order);
              if (!batchCheck.compatible) continue;
              isBatched = true;
              pairedOrderId = batchCheck.pairedOrderId;
              batchDetourKm = batchCheck.detourKm;
            }

            // Score: lower is better (primarily pickup distance in km)
            // - Slight preference for idle riders (active_orders === 0) unless batch is super tight
            // - During surge, reward compatible tight batches to maximize city throughput
            let score = nr.distance_km;
            if (isBatched && batchDetourKm !== null) {
              const surgeBatchBonus = surge.multiplier >= 1.2 ? 1.1 : 0.45;
              score = nr.distance_km + batchDetourKm * 0.5 - surgeBatchBonus;
            } else if (pendingCnt > 0) {
              score += pendingCnt * 1.5;
            }

            candidateScores.push({
              rider,
              distanceKm: nr.distance_km,
              score,
              radiusKm,
              isBatched,
              pairedOrderId,
              batchDetourKm,
            });
          }

          if (candidateScores.length > 0) {
            candidateScores.sort((a, b) => a.score - b.score || a.distanceKm - b.distanceKm);
            return candidateScores[0];
          }
        }
        return null;
      };

      // Pass 1: fresh candidates who haven't rejected/expired this order
      chosen = selectCandidate(false);

      // Pass 2: if everyone available already expired earlier (>15s ago), allow re-offering
      if (!chosen && priorOfferRows.length > 0) {
        const oldestExpired = priorOfferRows.some(
          (r) => r.status === 'EXPIRED' && r.responded_at !== null && now - r.responded_at > 15_000
        );
        if (oldestExpired) {
          chosen = selectCandidate(true);
        }
      }

      if (!chosen) {
        return {
          order_id: orderId,
          outcome: 'NO_RIDER_AVAILABLE',
          reason: `No eligible online rider within ${this.config.dispatchMaxRadiusKm} km`,
        };
      }

      const selected = chosen;
      const offerId = `ofr_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const expiresAt = now + this.config.offerTimeoutMs;

      this.db.db
        .prepare(
          `INSERT INTO dispatch_offers (
             id, order_id, rider_id, status, distance_km, score,
             is_batched, paired_order_id, batch_detour_km, radius_km,
             attempt_number, created_at, expires_at
           ) VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          offerId,
          orderId,
          selected.rider.id,
          round2(selected.distanceKm),
          round2(selected.score),
          selected.isBatched ? 1 : 0,
          selected.pairedOrderId,
          selected.batchDetourKm !== null ? round2(selected.batchDetourKm) : null,
          selected.radiusKm,
          attemptNumber,
          now,
          expiresAt
        );

      const offer = this.db.db
        .prepare('SELECT * FROM dispatch_offers WHERE id = ?')
        .get(offerId) as unknown as DispatchOfferRow;

      return { order_id: orderId, outcome: 'OFFER_CREATED', offer };
    });

    if (txResult.outcome === 'OFFER_CREATED' && txResult.offer) {
      this.stats.offersCreated++;
      if (txResult.offer.is_batched === 1) {
        this.stats.batchedOffersCreated++;
      }

      const order = this.orderService.getOrderRow(orderId);
      if (order?.ready_at) {
        const latency = Math.max(0, txResult.offer.created_at - order.ready_at);
        this.stats.dispatchLatenciesMs.push(latency);
        if (this.stats.dispatchLatenciesMs.length > 500) {
          this.stats.dispatchLatenciesMs.shift();
        }
      }

      this.eventBus.publish({
        type: 'dispatch.offer_created',
        order_id: orderId,
        rider_id: txResult.offer.rider_id,
        restaurant_id: order?.restaurant_id,
        timestamp: new Date().toISOString(),
        data: {
          offer_id: txResult.offer.id,
          rider_id: txResult.offer.rider_id,
          distance_km: txResult.offer.distance_km,
          is_batched: txResult.offer.is_batched === 1,
          paired_order_id: txResult.offer.paired_order_id,
          expires_at: new Date(txResult.offer.expires_at).toISOString(),
          attempt_number: txResult.offer.attempt_number,
        },
      });
    } else if (txResult.outcome === 'NO_RIDER_AVAILABLE') {
      this.eventBus.publish({
        type: 'dispatch.no_rider',
        order_id: orderId,
        timestamp: new Date().toISOString(),
        data: { reason: txResult.reason },
      });
    }

    return txResult;
  }

  /**
   * Evaluates whether a new order can be cleanly batched onto the route of a rider
   * who already carries 1 active order.
   */
  private evaluateBatchCompatibility(
    existingOrders: OrderRow[],
    newOrder: OrderRow
  ): { compatible: boolean; pairedOrderId: string | null; detourKm: number | null } {
    if (existingOrders.length !== 1) {
      return { compatible: false, pairedOrderId: null, detourKm: null };
    }

    const existing = existingOrders[0];
    const pickupDistKm = haversineKm(
      { lat: existing.pickup_lat, lng: existing.pickup_lng },
      { lat: newOrder.pickup_lat, lng: newOrder.pickup_lng }
    );

    if (pickupDistKm > this.config.batchPickupRadiusKm) {
      return { compatible: false, pairedOrderId: null, detourKm: null };
    }

    // Calculate extra detour distance compared to delivering each order individually
    const existingDirectKm = haversineKm(
      { lat: existing.pickup_lat, lng: existing.pickup_lng },
      { lat: existing.dropoff_lat, lng: existing.dropoff_lng }
    );
    const dropoffPairKm = haversineKm(
      { lat: existing.dropoff_lat, lng: existing.dropoff_lng },
      { lat: newOrder.dropoff_lat, lng: newOrder.dropoff_lng }
    );
    const newDirectKm = haversineKm(
      { lat: newOrder.pickup_lat, lng: newOrder.pickup_lng },
      { lat: newOrder.dropoff_lat, lng: newOrder.dropoff_lng }
    );

    const bestRouteKm = Math.min(
      pickupDistKm + newDirectKm + dropoffPairKm,
      pickupDistKm + existingDirectKm + dropoffPairKm
    );
    const detourKm = Math.max(0, bestRouteKm - Math.max(existingDirectKm, newDirectKm));

    if (detourKm > this.config.batchDropoffDetourKm) {
      return { compatible: false, pairedOrderId: null, detourKm: null };
    }

    return {
      compatible: true,
      pairedOrderId: existing.id,
      detourKm,
    };
  }

  private buildRadii(): number[] {
    const initial = Math.max(0.5, this.config.dispatchInitialRadiusKm);
    const max = Math.max(initial, this.config.dispatchMaxRadiusKm);
    const radii: number[] = [];
    let current = initial;
    while (current < max) {
      radii.push(current);
      current = current * 2;
    }
    radii.push(max);
    return radii;
  }

  /**
   * Lists active (PENDING and unexpired) offers for a rider.
   */
  public getActiveOffersForRider(riderId: string): ActiveOfferView[] {
    // Expire any overdue offers first so callers never see stale offers
    this.expireOverdueOffers();

    const now = Date.now();
    const rows = this.db.db
      .prepare(
        `SELECT o.*, ord.pickup_lat, ord.pickup_lng, ord.dropoff_lat, ord.dropoff_lng
         FROM dispatch_offers o
         JOIN orders ord ON ord.id = o.order_id
         WHERE o.rider_id = ? AND o.status = 'PENDING' AND o.expires_at > ?
         ORDER BY o.created_at ASC`
      )
      .all(riderId, now) as unknown as Array<
      DispatchOfferRow & {
        pickup_lat: number;
        pickup_lng: number;
        dropoff_lat: number;
        dropoff_lng: number;
      }
    >;

    return rows.map((r) => ({
      offer_id: r.id,
      order_id: r.order_id,
      rider_id: r.rider_id,
      status: r.status,
      distance_km: r.distance_km,
      score: r.score,
      radius_km: r.radius_km,
      attempt_number: r.attempt_number,
      is_batched: r.is_batched === 1,
      paired_order_id: r.paired_order_id,
      batch_detour_km: r.batch_detour_km,
      pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
      dropoff: { lat: r.dropoff_lat, lng: r.dropoff_lng },
      created_at: new Date(r.created_at).toISOString(),
      expires_at: new Date(r.expires_at).toISOString(),
    }));
  }

  /**
   * Atomically accepts an offer inside a BEGIN IMMEDIATE transaction.
   * Guarantees:
   *  - Late accepts after timeout are ALWAYS rejected (409 OFFER_EXPIRED)
   *  - Two riders can NEVER be assigned to the same order (409 ORDER_ALREADY_ASSIGNED)
   *  - A rider can NEVER exceed capacity (409 RIDER_AT_CAPACITY + SQLite CHECK constraint)
   */
  public acceptOffer(
    riderId: string,
    offerId: string,
    actor: AuthUser
  ): { offer: DispatchOfferRow; order: PublicOrder } {
    const now = Date.now();
    let expiredOrderToRedispatch: string | null = null;

    const txResult = this.db.transaction(() => {
      const offer = this.db.db
        .prepare('SELECT * FROM dispatch_offers WHERE id = ?')
        .get(offerId) as DispatchOfferRow | undefined;

      if (!offer) {
        throw AppError.notFound('OFFER_NOT_FOUND', `Dispatch offer '${offerId}' not found`);
      }

      if (offer.rider_id !== riderId) {
        throw AppError.forbidden(
          'OFFER_WRONG_RIDER',
          'This dispatch offer belongs to a different rider'
        );
      }

      if (offer.status === 'EXPIRED' || now >= offer.expires_at) {
        if (offer.status === 'PENDING') {
          this.db.db
            .prepare(
              `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ?
               WHERE id = ? AND status = 'PENDING'`
            )
            .run(now, offerId);
          this.stats.offersExpired++;
          expiredOrderToRedispatch = offer.order_id;
        }
        this.stats.lateAcceptsBlocked++;
        throw AppError.conflict(
          'OFFER_EXPIRED',
          'Dispatch offer has expired and can no longer be accepted',
          { expired_at: new Date(offer.expires_at).toISOString() }
        );
      }

      if (offer.status === 'ACCEPTED') {
        // Check if already accepted by this exact rider for this order
        const currentOrder = this.orderService.getOrderRow(offer.order_id);
        if (currentOrder && currentOrder.rider_id === riderId) {
          return { offer, orderRow: currentOrder, alreadyAccepted: true };
        }
        this.stats.doubleAssignBlocked++;
        throw AppError.conflict('OFFER_ALREADY_ACCEPTED', 'Offer was already accepted');
      }

      if (offer.status !== 'PENDING') {
        throw AppError.conflict(
          'OFFER_NOT_ACTIVE',
          `Offer is in state '${offer.status}' and cannot be accepted`
        );
      }

      // Check order eligibility
      const order = this.db.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(offer.order_id) as OrderRow | undefined;

      if (!order || order.status !== 'READY' || order.rider_id !== null) {
        this.db.db
          .prepare(
            `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ? AND status = 'PENDING'`
          )
          .run(now, offerId);
        this.stats.doubleAssignBlocked++;
        throw AppError.conflict(
          'ORDER_ALREADY_ASSIGNED',
          'Order is no longer available for assignment'
        );
      }

      // 1) Atomic conditional capacity increment
      const riderUpdate = this.db.db
        .prepare(
          `UPDATE riders
           SET active_orders = active_orders + 1, updated_at = ?
           WHERE id = ? AND active_orders < capacity`
        )
        .run(now, riderId);

      if (riderUpdate.changes !== 1) {
        this.stats.capacityConflictsBlocked++;
        throw AppError.conflict(
          'RIDER_AT_CAPACITY',
          'Rider is already at maximum carrying capacity'
        );
      }

      // 2) Atomic conditional order claim (rolls back rider increment if changes !== 1)
      let batchGroupId: string | null = null;
      if (offer.is_batched === 1 && offer.paired_order_id) {
        const paired = this.db.db
          .prepare('SELECT batch_group_id FROM orders WHERE id = ?')
          .get(offer.paired_order_id) as { batch_group_id: string | null } | undefined;
        batchGroupId =
          paired?.batch_group_id || `bch_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        this.db.db
          .prepare('UPDATE orders SET batch_group_id = ? WHERE id = ? AND batch_group_id IS NULL')
          .run(batchGroupId, offer.paired_order_id);
      }

      const orderUpdate = this.db.db
        .prepare(
          `UPDATE orders
           SET rider_id = ?, assigned_at = ?, assignment_version = assignment_version + 1,
               batch_group_id = COALESCE(?, batch_group_id), updated_at = ?
           WHERE id = ? AND rider_id IS NULL AND status = 'READY'`
        )
        .run(riderId, now, batchGroupId, now, offer.order_id);

      if (orderUpdate.changes !== 1) {
        this.stats.doubleAssignBlocked++;
        throw AppError.conflict(
          'ORDER_ALREADY_ASSIGNED',
          'Order was already assigned to another rider'
        );
      }

      // 3) Mark offer ACCEPTED
      const offerUpdate = this.db.db
        .prepare(
          `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = ?
           WHERE id = ? AND status = 'PENDING'`
        )
        .run(now, offerId);

      if (offerUpdate.changes !== 1) {
        throw AppError.conflict('OFFER_NOT_ACTIVE', 'Offer state changed concurrently');
      }

      // Cancel any other stray pending offers for this order (belt-and-suspenders)
      this.db.db
        .prepare(
          `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ?
           WHERE order_id = ? AND id != ? AND status = 'PENDING'`
        )
        .run(now, offer.order_id, offerId);

      this.db.db
        .prepare(
          `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
           VALUES (?, 'READY', 'READY', ?, ?, ?, ?)`
        )
        .run(
          offer.order_id,
          actor.id,
          actor.role,
          JSON.stringify({
            event: 'rider_assigned',
            rider_id: riderId,
            offer_id: offerId,
            is_batched: offer.is_batched === 1,
            batch_group_id: batchGroupId,
          }),
          now
        );

      const updatedOffer = this.db.db
        .prepare('SELECT * FROM dispatch_offers WHERE id = ?')
        .get(offerId) as unknown as DispatchOfferRow;
      const updatedOrder = this.orderService.getOrderRow(offer.order_id)!;

      return { offer: updatedOffer, orderRow: updatedOrder, alreadyAccepted: false };
    });

    if (expiredOrderToRedispatch) {
      // Do not wait; worker will also pick this up. Caller still gets 409 OFFER_EXPIRED.
      this.eventBus.publish({
        type: 'dispatch.offer_expired',
        order_id: expiredOrderToRedispatch,
        rider_id: riderId,
        timestamp: new Date().toISOString(),
        data: { offer_id: offerId, reason: 'expired_on_accept' },
      });
    }

    const publicOrder = this.orderService.toPublicOrder(txResult.orderRow);

    if (!txResult.alreadyAccepted) {
      this.stats.offersAccepted++;
      if (txResult.offer.is_batched === 1) {
        this.stats.batchedAssignments++;
      }

      const riderLoc = this.locationStore.getRiderLocation(riderId);
      this.eventBus.publish({
        type: 'order.assigned',
        order_id: publicOrder.id,
        rider_id: riderId,
        restaurant_id: publicOrder.restaurant_id,
        timestamp: new Date().toISOString(),
        data: {
          offer_id: txResult.offer.id,
          rider_id: riderId,
          is_batched: txResult.offer.is_batched === 1,
          batch_group_id: publicOrder.batch_group_id,
          rider_location: riderLoc
            ? { lat: riderLoc.lat, lng: riderLoc.lng }
            : null,
          eta: publicOrder.eta,
        },
      });
    }

    return { offer: txResult.offer, order: publicOrder };
  }

  /**
   * Explicitly rejects a pending offer so the worker immediately offers the order
   * to the next nearest eligible rider.
   */
  public rejectOffer(riderId: string, offerId: string): { orderId: string; offerId: string } {
    const now = Date.now();
    const result = this.db.transaction(() => {
      const offer = this.db.db
        .prepare('SELECT * FROM dispatch_offers WHERE id = ?')
        .get(offerId) as DispatchOfferRow | undefined;

      if (!offer) {
        throw AppError.notFound('OFFER_NOT_FOUND', `Dispatch offer '${offerId}' not found`);
      }
      if (offer.rider_id !== riderId) {
        throw AppError.forbidden(
          'OFFER_WRONG_RIDER',
          'This dispatch offer belongs to a different rider'
        );
      }
      if (offer.status !== 'PENDING') {
        throw AppError.conflict(
          'OFFER_NOT_ACTIVE',
          `Offer is already '${offer.status}' and cannot be rejected`
        );
      }

      this.db.db
        .prepare(
          `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = ? WHERE id = ? AND status = 'PENDING'`
        )
        .run(now, offerId);

      return { orderId: offer.order_id, offerId };
    });

    this.stats.offersRejected++;
    this.eventBus.publish({
      type: 'dispatch.offer_rejected',
      order_id: result.orderId,
      rider_id: riderId,
      timestamp: new Date().toISOString(),
      data: { offer_id: offerId },
    });

    return result;
  }

  /**
   * Expires all overdue PENDING offers and returns order IDs needing re-dispatch.
   */
  public expireOverdueOffers(now = Date.now()): string[] {
    const expiredOffers = this.db.transaction(() => {
      const overdue = this.db.db
        .prepare(
          `SELECT id, order_id, rider_id FROM dispatch_offers
           WHERE status = 'PENDING' AND expires_at <= ?`
        )
        .all(now) as Array<{ id: string; order_id: string; rider_id: string }>;

      if (overdue.length === 0) return [];

      const updateStmt = this.db.db.prepare(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ?
         WHERE id = ? AND status = 'PENDING'`
      );

      const actuallyExpired: Array<{ id: string; order_id: string; rider_id: string }> = [];
      for (const row of overdue) {
        const res = updateStmt.run(now, row.id);
        if (res.changes === 1) {
          actuallyExpired.push(row);
        }
      }
      return actuallyExpired;
    });

    const redispatchOrderIds: string[] = [];
    for (const exp of expiredOffers) {
      this.stats.offersExpired++;
      redispatchOrderIds.push(exp.order_id);
      this.eventBus.publish({
        type: 'dispatch.offer_expired',
        order_id: exp.order_id,
        rider_id: exp.rider_id,
        timestamp: new Date().toISOString(),
        data: { offer_id: exp.id, reason: 'timeout' },
      });
      this.logger.info('Dispatch offer expired', {
        offer_id: exp.id,
        order_id: exp.order_id,
        rider_id: exp.rider_id,
      });
    }

    return redispatchOrderIds;
  }

  /**
   * Returns unassigned READY orders that currently have no PENDING offer.
   */
  public findUnassignedReadyOrders(): string[] {
    const rows = this.db.db
      .prepare(
        `SELECT o.id FROM orders o
         WHERE o.status = 'READY'
           AND o.rider_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM dispatch_offers d
             WHERE d.order_id = o.id AND d.status = 'PENDING'
           )
         ORDER BY o.ready_at ASC, o.created_at ASC
         LIMIT 200`
      )
      .all() as Array<{ id: string }>;

    return rows.map((r) => r.id);
  }

  public getDispatchLatencyStats(): { p50_ms: number; p95_ms: number; sample_size: number } {
    const samples = [...this.stats.dispatchLatenciesMs].sort((a, b) => a - b);
    if (samples.length === 0) return { p50_ms: 0, p95_ms: 0, sample_size: 0 };
    const p50 = samples[Math.floor(samples.length * 0.5)] ?? 0;
    const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))] ?? 0;
    return { p50_ms: p50, p95_ms: p95, sample_size: samples.length };
  }
}
