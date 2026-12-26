import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config';
import { type AuthedRequest, requireAuth, requireRoles } from '../lib/auth';
import { AppError } from '../lib/errors';
import { validateBody } from '../lib/validation';
import type { EtaService } from '../services/etaService';
import type { OrderService } from '../services/orderService';
import type { EventBus } from '../stores/eventBus';
import type { LocationStore } from '../stores/locationStore';
import type { OrderStatus, RealtimeEvent } from '../types';

const coordsSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  address: z.string().max(300).optional(),
});

const itemInputSchema = z
  .object({
    name: z.string().min(1).max(200),
    quantity: z.number().int().min(1).max(100).optional(),
    qty: z.number().int().min(1).max(100).optional(),
    price: z.number().min(0).max(100000).optional(),
    unit_price: z.number().min(0).max(100000).optional(),
  })
  .transform((item, ctx) => {
    const quantity = item.quantity ?? item.qty;
    const price = item.price ?? item.unit_price;
    if (quantity === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Item quantity (or qty) is required' });
      return z.NEVER;
    }
    if (price === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Item price (or unit_price) is required' });
      return z.NEVER;
    }
    return { name: item.name, quantity, price };
  });

const createOrderSchema = z
  .object({
    restaurant_id: z.string().min(1),
    items: z.array(itemInputSchema).min(1).max(100),
    dropoff: coordsSchema.optional(),
    delivery_address: coordsSchema.optional(),
    delivery_location: coordsSchema.optional(),
    customer_id: z.string().min(1).optional(),
  })
  .transform((data, ctx) => {
    const dropoff = data.dropoff ?? data.delivery_address ?? data.delivery_location;
    if (!dropoff) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'dropoff (or delivery_address) with {lat, lng} is required',
      });
      return z.NEVER;
    }
    return {
      restaurant_id: data.restaurant_id,
      items: data.items,
      dropoff,
      ...(data.customer_id ? { customer_id: data.customer_id } : {}),
    };
  });

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

export function createOrderRoutes(
  orderService: OrderService,
  locationStore: LocationStore,
  etaService: EtaService,
  eventBus: EventBus,
  config: AppConfig
): Router {
  const router = Router();

  // POST /api/orders (requires Idempotency-Key header)
  router.post(
    '/api/orders',
    requireAuth(config.jwtSecret),
    requireRoles('customer', 'admin'),
    validateBody(createOrderSchema),
    (req: AuthedRequest, res, next) => {
      try {
        const idempotencyKey =
          (req.headers['idempotency-key'] as string | undefined) ||
          (req.headers['x-idempotency-key'] as string | undefined) ||
          '';

        if (!idempotencyKey.trim()) {
          throw AppError.badRequest(
            'MISSING_IDEMPOTENCY_KEY',
            'Idempotency-Key header is required on POST /api/orders'
          );
        }

        const { order, replayed, statusCode } = orderService.createOrder(
          req.user!,
          req.body,
          idempotencyKey
        );

        if (replayed) {
          res.setHeader('Idempotent-Replayed', 'true');
        }
        res.status(replayed ? statusCode : 201).json(order);
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/orders (scoped to authenticated user's role)
  router.get('/api/orders', requireAuth(config.jwtSecret), (req: AuthedRequest, res, next) => {
    try {
      const status = typeof req.query.status === 'string'
        ? (req.query.status.toUpperCase() as OrderStatus)
        : undefined;
      const limit = req.query.limit ? Number(req.query.limit) : 50;
      const orders = orderService.listOrders(req.user!, status, Number.isFinite(limit) ? limit : 50);
      res.json({ orders, count: orders.length });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/orders/:id
  router.get('/api/orders/:id', requireAuth(config.jwtSecret), (req: AuthedRequest, res, next) => {
    try {
      const order = orderService.getOrder(req.params.id, req.user!);
      const events = orderService.getOrderEvents(order.id).map((e) => ({
        from_status: e.from_status,
        to_status: e.to_status,
        actor_role: e.actor_role,
        metadata: e.metadata_json ? JSON.parse(e.metadata_json) : null,
        created_at: new Date(e.created_at).toISOString(),
      }));
      res.json({ ...order, events });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/orders/:id/status
  router.post(
    '/api/orders/:id/status',
    requireAuth(config.jwtSecret),
    validateBody(updateStatusSchema),
    (req: AuthedRequest, res, next) => {
      try {
        const { status, reason } = req.body as z.infer<typeof updateStatusSchema>;
        const { order, idempotent } = orderService.transitionStatus(
          req.params.id,
          status,
          req.user!,
          reason
        );
        if (idempotent) {
          res.setHeader('Idempotent-Replayed', 'true');
        }
        res.status(200).json(order);
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/orders/:id/track (Server-Sent Events live tracking stream)
  // Supports Authorization: Bearer <jwt> OR ?token=<jwt> for browser EventSource.
  router.get(
    '/api/orders/:id/track',
    requireAuth(config.jwtSecret, true),
    (req: AuthedRequest, res, next) => {
      try {
        const orderRow = orderService.getOrderRow(req.params.id);
        if (!orderRow) {
          throw AppError.notFound('ORDER_NOT_FOUND', `Order '${req.params.id}' not found`);
        }
        orderService.assertCanViewOrder(orderRow, req.user!);

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        const sendEvent = (eventName: string, payload: unknown) => {
          if (res.writableEnded || res.destroyed) return;
          res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        };

        // Emit immediate snapshot with current status, rider location, and ETA
        const publicOrder = orderService.toPublicOrder(orderRow);
        const riderLoc = orderRow.rider_id ? locationStore.getRiderLocation(orderRow.rider_id) : null;
        const eta = etaService.computeEta(orderRow);

        sendEvent('snapshot', {
          order_id: publicOrder.id,
          status: publicOrder.status,
          payment_status: publicOrder.payment_status,
          rider_id: publicOrder.rider_id,
          rider_location: riderLoc
            ? {
                lat: riderLoc.lat,
                lng: riderLoc.lng,
                heading: riderLoc.heading,
                speed_kmh: riderLoc.speed_kmh,
                is_online: riderLoc.is_online,
                last_seen_at: new Date(riderLoc.last_seen_at).toISOString(),
              }
            : null,
          pickup: publicOrder.pickup,
          dropoff: publicOrder.dropoff,
          eta,
          timestamp: new Date().toISOString(),
        });

        const unsubscribe = eventBus.subscribeOrder(orderRow.id, (evt: RealtimeEvent) => {
          sendEvent(evt.type, evt);
        });

        // Periodic keepalive comment prevents idle proxy disconnects
        const heartbeat = setInterval(() => {
          if (res.writableEnded || res.destroyed) return;
          res.write(`: keepalive ${Date.now()}\n\n`);
        }, 15_000);
        heartbeat.unref?.();

        req.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
          if (!res.writableEnded) {
            res.end();
          }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
