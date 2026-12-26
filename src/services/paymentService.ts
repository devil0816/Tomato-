import crypto from 'node:crypto';
import type { AppDatabase } from '../db/database';
import { AppError } from '../lib/errors';
import type { EventBus } from '../stores/eventBus';
import type { OrderRow } from '../types';
import type { OrderService } from './orderService';

export interface ParsedSignatureHeader {
  timestampSec: number;
  signatures: string[];
}

export function parseSignatureHeader(header: string | undefined): ParsedSignatureHeader {
  if (!header || typeof header !== 'string') {
    throw AppError.unauthorized('MISSING_SIGNATURE', 'Missing X-Signature webhook header');
  }

  let timestampSec: number | null = null;
  const signatures: string[] = [];

  for (const part of header.split(',')) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (key === 't') {
      const parsed = Number(value);
      if (Number.isInteger(parsed) && parsed > 0) {
        timestampSec = parsed;
      }
    } else if (key === 'v1' && /^[0-9a-fA-F]{64}$/.test(value)) {
      signatures.push(value.toLowerCase());
    }
  }

  if (timestampSec === null || signatures.length === 0) {
    throw AppError.unauthorized(
      'INVALID_SIGNATURE_FORMAT',
      'X-Signature must match format t=<unix_seconds>,v1=<hex_hmac_sha256>'
    );
  }

  return { timestampSec, signatures };
}

export function computeWebhookSignature(
  secret: string,
  timestampSec: number,
  rawBody: string | Buffer
): string {
  const bodyStr = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${bodyStr}`, 'utf8')
    .digest('hex');
}

export interface WebhookPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount?: number;
  };
}

export interface WebhookResult {
  received: true;
  duplicate: boolean;
  event_id: string;
  order_id: string;
  order_status: string;
  payment_status: string;
}

export class PaymentService {
  private readonly db: AppDatabase;
  private readonly eventBus: EventBus;
  private readonly orderService: OrderService;
  private readonly webhookSecret: string;
  private readonly toleranceSec: number;

  constructor(
    db: AppDatabase,
    eventBus: EventBus,
    orderService: OrderService,
    webhookSecret: string,
    toleranceSec: number
  ) {
    this.db = db;
    this.eventBus = eventBus;
    this.orderService = orderService;
    this.webhookSecret = webhookSecret;
    this.toleranceSec = toleranceSec;
  }

  /**
   * Verifies HMAC-SHA256 signature over "<t>.<rawBody>", checks timestamp replay window,
   * validates payload & amount, and idempotently processes payment events.
   */
  public verifyAndProcessWebhook(
    rawBody: Buffer | string,
    signatureHeader: string | undefined,
    payload: WebhookPayload
  ): WebhookResult {
    const { timestampSec, signatures } = parseSignatureHeader(signatureHeader);

    // Replay window check (reject old timestamps or suspiciously far-future timestamps)
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec - timestampSec > this.toleranceSec) {
      throw AppError.unauthorized(
        'WEBHOOK_TIMESTAMP_EXPIRED',
        `Webhook timestamp is older than allowed tolerance (${this.toleranceSec}s)`,
        { age_seconds: nowSec - timestampSec, tolerance_seconds: this.toleranceSec }
      );
    }
    if (timestampSec - nowSec > 60) {
      throw AppError.unauthorized(
        'WEBHOOK_TIMESTAMP_INVALID',
        'Webhook timestamp is too far in the future'
      );
    }

    // Constant-time HMAC-SHA256 verification against EXACT raw request body
    const expectedHex = computeWebhookSignature(this.webhookSecret, timestampSec, rawBody);
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const matched = signatures.some((sigHex) => {
      const sigBuf = Buffer.from(sigHex, 'hex');
      return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
    });

    if (!matched) {
      throw AppError.unauthorized(
        'INVALID_WEBHOOK_SIGNATURE',
        'Webhook HMAC-SHA256 signature verification failed'
      );
    }

    if (!payload.id || !payload.type || !payload.data?.order_id) {
      throw AppError.badRequest(
        'INVALID_WEBHOOK_PAYLOAD',
        'Webhook payload requires id, type, and data.order_id'
      );
    }

    const rawStr = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');

    const txResult = this.db.transaction(() => {
      // Idempotency check on event_id (PK constraint also prevents race duplicates)
      const existingEvent = this.db.db
        .prepare('SELECT event_id, order_id FROM payment_events WHERE event_id = ?')
        .get(payload.id) as { event_id: string; order_id: string } | undefined;

      if (existingEvent) {
        const currentOrder = this.db.db
          .prepare('SELECT * FROM orders WHERE id = ?')
          .get(existingEvent.order_id) as OrderRow | undefined;
        return {
          duplicate: true,
          orderId: existingEvent.order_id,
          orderStatus: currentOrder?.status ?? 'UNKNOWN',
          paymentStatus: currentOrder?.payment_status ?? 'UNKNOWN',
          transitionedToAccepted: false,
          restaurantId: currentOrder?.restaurant_id,
        };
      }

      const order = this.db.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(payload.data.order_id) as OrderRow | undefined;

      if (!order) {
        throw AppError.notFound(
          'ORDER_NOT_FOUND',
          `Order '${payload.data.order_id}' referenced by payment webhook was not found`
        );
      }

      const amount =
        payload.data.amount !== undefined ? Number(payload.data.amount) : order.total;
      if (
        payload.type === 'payment.succeeded' &&
        payload.data.amount !== undefined &&
        Math.abs(amount - order.total) > 0.01
      ) {
        throw AppError.badRequest(
          'PAYMENT_AMOUNT_MISMATCH',
          `Payment amount (${amount}) does not match order total (${order.total})`,
          { expected: order.total, received: amount }
        );
      }

      const now = Date.now();
      this.db.db
        .prepare(
          `INSERT INTO payment_events (event_id, order_id, event_type, amount, raw_payload, processed_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(payload.id, order.id, payload.type, amount, rawStr, now);

      let newOrderStatus = order.status;
      let newPaymentStatus = order.payment_status;
      let transitionedToAccepted = false;

      if (payload.type === 'payment.succeeded') {
        newPaymentStatus = 'SUCCEEDED';
        if (order.status === 'PLACED') {
          newOrderStatus = 'ACCEPTED';
          transitionedToAccepted = true;
          this.db.db
            .prepare(
              `UPDATE orders
               SET payment_status = 'SUCCEEDED', paid_at = COALESCE(paid_at, ?),
                   status = 'ACCEPTED', accepted_at = COALESCE(accepted_at, ?), updated_at = ?
               WHERE id = ? AND status = 'PLACED'`
            )
            .run(now, now, now, order.id);

          this.db.db
            .prepare(
              `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
               VALUES (?, 'PLACED', 'ACCEPTED', 'payment_webhook', 'admin', ?, ?)`
            )
            .run(
              order.id,
              JSON.stringify({ event_id: payload.id, amount }),
              now
            );
        } else {
          this.db.db
            .prepare(
              `UPDATE orders SET payment_status = 'SUCCEEDED', paid_at = COALESCE(paid_at, ?), updated_at = ? WHERE id = ?`
            )
            .run(now, now, order.id);
        }
      } else if (payload.type === 'payment.failed') {
        if (order.payment_status === 'PENDING') {
          newPaymentStatus = 'FAILED';
          this.db.db
            .prepare(
              `UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ? AND payment_status = 'PENDING'`
            )
            .run(now, order.id);
        }
      }

      return {
        duplicate: false,
        orderId: order.id,
        orderStatus: newOrderStatus,
        paymentStatus: newPaymentStatus,
        transitionedToAccepted,
        restaurantId: order.restaurant_id,
      };
    });

    if (!txResult.duplicate) {
      this.eventBus.publish({
        type: 'order.payment',
        order_id: txResult.orderId,
        restaurant_id: txResult.restaurantId,
        timestamp: new Date().toISOString(),
        data: {
          event_id: payload.id,
          event_type: payload.type,
          payment_status: txResult.paymentStatus,
        },
      });

      if (txResult.transitionedToAccepted) {
        const orderRow = this.orderService.getOrderRow(txResult.orderId);
        const publicOrder = orderRow ? this.orderService.toPublicOrder(orderRow) : null;
        this.eventBus.publish({
          type: 'order.status',
          order_id: txResult.orderId,
          restaurant_id: txResult.restaurantId,
          timestamp: new Date().toISOString(),
          data: {
            from_status: 'PLACED',
            status: 'ACCEPTED',
            trigger: 'payment.succeeded',
            eta: publicOrder?.eta ?? null,
          },
        });
      }
    }

    return {
      received: true,
      duplicate: txResult.duplicate,
      event_id: payload.id,
      order_id: txResult.orderId,
      order_status: txResult.orderStatus,
      payment_status: txResult.paymentStatus,
    };
  }
}
