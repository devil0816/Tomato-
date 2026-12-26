import crypto from 'node:crypto';
import type { AppDatabase } from '../db/database';
import { AppError } from '../lib/errors';
import { haversineKm, round2 } from '../lib/geo';
import type { EventBus } from '../stores/eventBus';
import type {
  AuthUser,
  OrderEventRow,
  OrderItem,
  OrderRow,
  OrderStatus,
  PublicOrder,
  RestaurantRow,
} from '../types';
import type { EtaService } from './etaService';
import { assertLegalTransition } from './stateMachine';
import type { SurgeService } from './surgeService';

export interface CreateOrderInput {
  restaurant_id: string;
  items: OrderItem[];
  dropoff: { lat: number; lng: number; address?: string };
  customer_id?: string;
}

export interface OrderServiceCallbacks {
  onOrderReady?: (orderId: string) => void;
  onRiderFreed?: (riderId: string) => void;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export class OrderService {
  private readonly db: AppDatabase;
  private readonly eventBus: EventBus;
  private readonly etaService: EtaService;
  private readonly surgeService: SurgeService;
  private callbacks: OrderServiceCallbacks = {};

  constructor(
    db: AppDatabase,
    eventBus: EventBus,
    etaService: EtaService,
    surgeService: SurgeService
  ) {
    this.db = db;
    this.eventBus = eventBus;
    this.etaService = etaService;
    this.surgeService = surgeService;
  }

  public setCallbacks(callbacks: OrderServiceCallbacks): void {
    this.callbacks = callbacks;
  }

  public getOrderRow(orderId: string): OrderRow | undefined {
    return this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
      | OrderRow
      | undefined;
  }

  public getRestaurant(restaurantId: string): RestaurantRow | undefined {
    return this.db.db.prepare('SELECT * FROM restaurants WHERE id = ?').get(restaurantId) as
      | RestaurantRow
      | undefined;
  }

  public toPublicOrder(row: OrderRow): PublicOrder {
    const items = JSON.parse(row.items_json) as OrderItem[];
    const eta = this.etaService.computeEta(row);
    return {
      id: row.id,
      customer_id: row.customer_id,
      restaurant_id: row.restaurant_id,
      rider_id: row.rider_id,
      status: row.status,
      payment_status: row.payment_status,
      items,
      subtotal: round2(row.subtotal),
      surge_multiplier: round2(row.surge_multiplier),
      delivery_fee: round2(row.delivery_fee),
      total: round2(row.total),
      pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
      dropoff: {
        lat: row.dropoff_lat,
        lng: row.dropoff_lng,
        ...(row.dropoff_address ? { address: row.dropoff_address } : {}),
      },
      eta,
      batch_group_id: row.batch_group_id,
      cancel_reason: row.cancel_reason,
      assignment_version: row.assignment_version,
      timestamps: {
        created_at: new Date(row.created_at).toISOString(),
        paid_at: row.paid_at ? new Date(row.paid_at).toISOString() : null,
        accepted_at: row.accepted_at ? new Date(row.accepted_at).toISOString() : null,
        ready_at: row.ready_at ? new Date(row.ready_at).toISOString() : null,
        assigned_at: row.assigned_at ? new Date(row.assigned_at).toISOString() : null,
        picked_up_at: row.picked_up_at ? new Date(row.picked_up_at).toISOString() : null,
        delivered_at: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
        cancelled_at: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
        updated_at: new Date(row.updated_at).toISOString(),
      },
    };
  }

  public assertCanViewOrder(order: OrderRow, user: AuthUser): void {
    if (user.role === 'admin') return;
    if (user.role === 'customer' && order.customer_id === user.id) return;
    if (user.role === 'restaurant') {
      const rest = this.getRestaurant(order.restaurant_id);
      if (rest && (rest.owner_id === user.id || rest.id === user.id)) return;
    }
    if (user.role === 'rider') {
      const rider = this.db.db
        .prepare('SELECT id FROM riders WHERE user_id = ?')
        .get(user.id) as { id: string } | undefined;
      if (rider && (order.rider_id === rider.id || order.rider_id === user.id)) return;
      // Also allow rider to view if they have a pending offer for this order
      if (rider) {
        const offer = this.db.db
          .prepare(
            `SELECT id FROM dispatch_offers WHERE order_id = ? AND rider_id = ? AND status = 'PENDING'`
          )
          .get(order.id, rider.id);
        if (offer) return;
      }
    }
    throw AppError.forbidden('FORBIDDEN_ORDER_ACCESS', 'You are not authorized to access this order');
  }

  public getOrder(orderId: string, user: AuthUser): PublicOrder {
    const row = this.getOrderRow(orderId);
    if (!row) {
      throw AppError.notFound('ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    }
    this.assertCanViewOrder(row, user);
    return this.toPublicOrder(row);
  }

  public getOrderEvents(orderId: string): OrderEventRow[] {
    return this.db.db
      .prepare('SELECT * FROM order_events WHERE order_id = ? ORDER BY id ASC')
      .all(orderId) as unknown as OrderEventRow[];
  }

  public listOrders(user: AuthUser, statusFilter?: OrderStatus, limit = 50): PublicOrder[] {
    const safeLimit = Math.max(1, Math.min(200, limit));
    let rows: OrderRow[] = [];

    if (user.role === 'admin') {
      if (statusFilter) {
        rows = this.db.db
          .prepare('SELECT * FROM orders WHERE status = ? ORDER BY created_at DESC LIMIT ?')
          .all(statusFilter, safeLimit) as unknown as OrderRow[];
      } else {
        rows = this.db.db
          .prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT ?')
          .all(safeLimit) as unknown as OrderRow[];
      }
    } else if (user.role === 'customer') {
      if (statusFilter) {
        rows = this.db.db
          .prepare(
            'SELECT * FROM orders WHERE customer_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?'
          )
          .all(user.id, statusFilter, safeLimit) as unknown as OrderRow[];
      } else {
        rows = this.db.db
          .prepare('SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT ?')
          .all(user.id, safeLimit) as unknown as OrderRow[];
      }
    } else if (user.role === 'restaurant') {
      rows = this.db.db
        .prepare(
          `SELECT o.* FROM orders o
           JOIN restaurants r ON r.id = o.restaurant_id
           WHERE r.owner_id = ? ${statusFilter ? 'AND o.status = ?' : ''}
           ORDER BY o.created_at DESC LIMIT ?`
        )
        .all(...(statusFilter ? [user.id, statusFilter, safeLimit] : [user.id, safeLimit])) as unknown as OrderRow[];
    } else {
      const rider = this.db.db
        .prepare('SELECT id FROM riders WHERE user_id = ?')
        .get(user.id) as { id: string } | undefined;
      if (!rider) return [];
      rows = this.db.db
        .prepare(
          `SELECT * FROM orders
           WHERE rider_id = ? ${statusFilter ? 'AND status = ?' : ''}
           ORDER BY created_at DESC LIMIT ?`
        )
        .all(...(statusFilter ? [rider.id, statusFilter, safeLimit] : [rider.id, safeLimit])) as unknown as OrderRow[];
    }

    return rows.map((r) => this.toPublicOrder(r));
  }

  /**
   * Idempotent order creation backed by SQLite idempotency_keys table.
   * Same key + same payload hash returns cached order with replayed=true.
   * Same key + different payload hash throws 409 IDEMPOTENCY_CONFLICT.
   */
  public createOrder(
    user: AuthUser,
    input: CreateOrderInput,
    idempotencyKey: string
  ): { order: PublicOrder; replayed: boolean; statusCode: number } {
    if (!idempotencyKey || idempotencyKey.trim().length < 1 || idempotencyKey.length > 200) {
      throw AppError.badRequest(
        'MISSING_IDEMPOTENCY_KEY',
        'Header Idempotency-Key is required (1-200 characters)'
      );
    }

    const trimmedKey = idempotencyKey.trim();
    const requestHash = crypto
      .createHash('sha256')
      .update(canonicalJson(input))
      .digest('hex');

    const result = this.db.transaction(() => {
      const existing = this.db.db
        .prepare(
          'SELECT request_hash, status_code, response_json FROM idempotency_keys WHERE actor_id = ? AND idempotency_key = ?'
        )
        .get(user.id, trimmedKey) as
        | { request_hash: string; status_code: number; response_json: string }
        | undefined;

      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw AppError.conflict(
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key was already used with a different request payload'
          );
        }
        const cached = JSON.parse(existing.response_json) as { id: string };
        const freshRow = this.getOrderRow(cached.id);
        return {
          row: freshRow,
          replayed: true,
          statusCode: existing.status_code,
          cachedJson: existing.response_json,
        };
      }

      const restaurant = this.getRestaurant(input.restaurant_id);
      if (!restaurant) {
        throw AppError.notFound(
          'RESTAURANT_NOT_FOUND',
          `Restaurant '${input.restaurant_id}' not found`
        );
      }

      const customerId = user.role === 'admin' && input.customer_id ? input.customer_id : user.id;
      if (user.role === 'admin' && input.customer_id) {
        const cust = this.db.db
          .prepare('SELECT id FROM users WHERE id = ?')
          .get(input.customer_id);
        if (!cust) {
          throw AppError.notFound('CUSTOMER_NOT_FOUND', `Customer '${input.customer_id}' not found`);
        }
      }

      const subtotal = round2(
        input.items.reduce((sum, item) => sum + item.price * item.quantity, 0)
      );
      const distanceKm = haversineKm(
        { lat: restaurant.lat, lng: restaurant.lng },
        { lat: input.dropoff.lat, lng: input.dropoff.lng }
      );
      const surge = this.surgeService.getSnapshot();
      const baseDeliveryFee = round2(2.0 + distanceKm * 0.5);
      const deliveryFee = round2(baseDeliveryFee * surge.multiplier);
      const total = round2(subtotal + deliveryFee);

      const now = Date.now();
      const orderId = `ord_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

      this.db.db
        .prepare(
          `INSERT INTO orders (
             id, customer_id, restaurant_id, rider_id, status, payment_status,
             items_json, subtotal, surge_multiplier, delivery_fee, total,
             pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, dropoff_address,
             prep_time_min, created_at, updated_at
           ) VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          orderId,
          customerId,
          restaurant.id,
          JSON.stringify(input.items),
          subtotal,
          surge.multiplier,
          deliveryFee,
          total,
          restaurant.lat,
          restaurant.lng,
          input.dropoff.lat,
          input.dropoff.lng,
          input.dropoff.address ?? null,
          restaurant.prep_time_min,
          now,
          now
        );

      this.db.db
        .prepare(
          `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
           VALUES (?, NULL, 'PLACED', ?, ?, ?, ?)`
        )
        .run(
          orderId,
          user.id,
          user.role,
          JSON.stringify({ total, surge_multiplier: surge.multiplier, item_count: input.items.length }),
          now
        );

      const createdRow = this.getOrderRow(orderId)!;
      const publicOrder = this.toPublicOrder(createdRow);

      this.db.db
        .prepare(
          `INSERT INTO idempotency_keys (actor_id, idempotency_key, request_hash, status_code, response_json, created_at)
           VALUES (?, ?, ?, 201, ?, ?)`
        )
        .run(user.id, trimmedKey, requestHash, JSON.stringify(publicOrder), now);

      return {
        row: createdRow,
        replayed: false,
        statusCode: 201,
        publicOrder,
      };
    });

    if (result.replayed) {
      const order = result.row
        ? this.toPublicOrder(result.row)
        : (JSON.parse(result.cachedJson!) as PublicOrder);
      return { order, replayed: true, statusCode: result.statusCode };
    }

    const order = result.publicOrder!;
    this.eventBus.publish({
      type: 'order.created',
      order_id: order.id,
      restaurant_id: order.restaurant_id,
      timestamp: new Date().toISOString(),
      data: {
        status: order.status,
        total: order.total,
        surge_multiplier: order.surge_multiplier,
      },
    });

    return { order, replayed: false, statusCode: 201 };
  }

  /**
   * Transitions an order's state enforcing the strict state machine, role ownership,
   * payment gating, rider capacity release on DELIVERED/CANCELLED, and async dispatch enqueue.
   */
  public transitionStatus(
    orderId: string,
    targetStatus: OrderStatus,
    user: AuthUser,
    reason?: string
  ): { order: PublicOrder; idempotent?: boolean } {
    let shouldEnqueueDispatch = false;
    let freedRiderId: string | null = null;
    let prevStatus: OrderStatus = 'PLACED';
    let wasIdempotent = false;

    const updatedRow = this.db.transaction(() => {
      const order = this.getOrderRow(orderId);
      if (!order) {
        throw AppError.notFound('ORDER_NOT_FOUND', `Order '${orderId}' not found`);
      }
      prevStatus = order.status;

      // Verify ownership for non-admin actors
      if (user.role === 'customer' && order.customer_id !== user.id) {
        throw AppError.forbidden('FORBIDDEN_ORDER_ACCESS', 'You can only update your own orders');
      }
      if (user.role === 'restaurant') {
        const rest = this.getRestaurant(order.restaurant_id);
        if (!rest || rest.owner_id !== user.id) {
          throw AppError.forbidden('FORBIDDEN_ORDER_ACCESS', 'You can only update your restaurant orders');
        }
      }
      if (user.role === 'rider') {
        const rider = this.db.db
          .prepare('SELECT id FROM riders WHERE user_id = ?')
          .get(user.id) as { id: string } | undefined;
        if (!rider || order.rider_id !== rider.id) {
          throw AppError.forbidden('FORBIDDEN_ORDER_ACCESS', 'You can only update orders assigned to you');
        }
      }

      const check = assertLegalTransition({
        from: order.status,
        to: targetStatus,
        role: user.role,
        paymentStatus: order.payment_status,
        hasAssignedRider: Boolean(order.rider_id),
      });

      if (check.idempotent) {
        wasIdempotent = true;
        return order;
      }

      const now = Date.now();
      let sql = 'UPDATE orders SET status = ?, updated_at = ?';
      const params: (string | number | null)[] = [targetStatus, now];

      if (targetStatus === 'ACCEPTED') {
        sql += ', accepted_at = ?';
        params.push(now);
      } else if (targetStatus === 'READY') {
        sql += ', ready_at = ?';
        params.push(now);
        if (!order.rider_id) {
          shouldEnqueueDispatch = true;
        }
      } else if (targetStatus === 'PICKED_UP') {
        sql += ', picked_up_at = ?';
        params.push(now);
      } else if (targetStatus === 'DELIVERED') {
        sql += ', delivered_at = ?';
        params.push(now);
        if (order.rider_id) {
          this.db.db
            .prepare(
              'UPDATE riders SET active_orders = MAX(0, active_orders - 1), updated_at = ? WHERE id = ?'
            )
            .run(now, order.rider_id);
          freedRiderId = order.rider_id;
        }
      } else if (targetStatus === 'CANCELLED') {
        sql += ', cancelled_at = ?, cancel_reason = ?, cancelled_by = ?';
        params.push(now, reason ?? null, user.id);

        // Cancel any pending offers immediately
        this.db.db
          .prepare(
            `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ?
             WHERE order_id = ? AND status = 'PENDING'`
          )
          .run(now, orderId);

        // Free rider capacity if assigned before pickup
        if (order.rider_id) {
          this.db.db
            .prepare(
              'UPDATE riders SET active_orders = MAX(0, active_orders - 1), updated_at = ? WHERE id = ?'
            )
            .run(now, order.rider_id);
          freedRiderId = order.rider_id;
        }
      }

      sql += ' WHERE id = ? AND status = ?';
      params.push(orderId, order.status);

      const updateRes = this.db.db.prepare(sql).run(...params);
      if (updateRes.changes !== 1) {
        throw AppError.conflict(
          'CONCURRENT_STATE_CHANGE',
          'Order state changed concurrently; please retry'
        );
      }

      this.db.db
        .prepare(
          `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          orderId,
          order.status,
          targetStatus,
          user.id,
          user.role,
          reason ? JSON.stringify({ reason }) : null,
          now
        );

      return this.getOrderRow(orderId)!;
    });

    const publicOrder = this.toPublicOrder(updatedRow);

    if (!wasIdempotent) {
      this.eventBus.publish({
        type: 'order.status',
        order_id: publicOrder.id,
        rider_id: publicOrder.rider_id ?? undefined,
        restaurant_id: publicOrder.restaurant_id,
        timestamp: new Date().toISOString(),
        data: {
          from_status: prevStatus,
          status: publicOrder.status,
          eta: publicOrder.eta,
          ...(reason ? { reason } : {}),
        },
      });
    }

    // NEVER run dispatch inside the HTTP request transaction; only enqueue to async worker.
    if (shouldEnqueueDispatch && this.callbacks.onOrderReady) {
      this.callbacks.onOrderReady(publicOrder.id);
    }
    if (freedRiderId && this.callbacks.onRiderFreed) {
      this.callbacks.onRiderFreed(freedRiderId);
    }

    return { order: publicOrder, ...(wasIdempotent ? { idempotent: true } : {}) };
  }
}
