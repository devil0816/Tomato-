import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config';
import type { AppDatabase } from '../db/database';
import { type AuthedRequest, requireAuth, requireRoles } from '../lib/auth';
import { AppError } from '../lib/errors';
import { validateBody } from '../lib/validation';
import type { DispatchService } from '../services/dispatchService';
import type { DispatchWorker } from '../services/dispatchWorker';
import type { EtaService } from '../services/etaService';
import type { EventBus } from '../stores/eventBus';
import type { LocationStore } from '../stores/locationStore';
import type { OrderRow, RiderRow } from '../types';

const locationPingSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_kmh: z.number().min(0).max(200).optional(),
  timestamp: z.union([z.number(), z.string()]).optional(),
});

function resolveRiderAndAuthorize(
  db: AppDatabase,
  riderId: string,
  user: NonNullable<AuthedRequest['user']>
): RiderRow {
  const rider = db.db.prepare('SELECT * FROM riders WHERE id = ?').get(riderId) as
    | RiderRow
    | undefined;
  if (!rider) {
    throw AppError.notFound('RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
  }
  if (user.role !== 'admin' && rider.user_id !== user.id) {
    throw AppError.forbidden(
      'FORBIDDEN_RIDER_ACCESS',
      'You are not authorized to act on behalf of this rider'
    );
  }
  return rider;
}

export function createRiderRoutes(
  db: AppDatabase,
  locationStore: LocationStore,
  dispatchService: DispatchService,
  dispatchWorker: DispatchWorker,
  etaService: EtaService,
  eventBus: EventBus,
  config: AppConfig
): Router {
  const router = Router();

  // GET /api/riders (admin/ops overview)
  router.get(
    '/api/riders',
    requireAuth(config.jwtSecret),
    requireRoles('admin'),
    (_req, res) => {
      const rows = db.db.prepare('SELECT * FROM riders ORDER BY updated_at DESC').all() as unknown as RiderRow[];
      const riders = rows.map((r) => {
        const live = locationStore.getRiderLocation(r.id);
        return {
          id: r.id,
          name: r.name,
          capacity: r.capacity,
          active_orders: r.active_orders,
          status: live?.is_online ? 'ONLINE' : 'OFFLINE',
          lat: live?.lat ?? r.lat,
          lng: live?.lng ?? r.lng,
          heading: live?.heading ?? r.heading,
          speed_kmh: live?.speed_kmh ?? r.speed_kmh,
          last_seen_at: live ? new Date(live.last_seen_at).toISOString() : null,
        };
      });
      res.json({ riders, count: riders.length });
    }
  );

  // GET /api/riders/:id
  router.get('/api/riders/:id', requireAuth(config.jwtSecret), (req: AuthedRequest, res, next) => {
    try {
      const rider = resolveRiderAndAuthorize(db, req.params.id, req.user!);
      const live = locationStore.getRiderLocation(rider.id);
      res.json({
        id: rider.id,
        name: rider.name,
        capacity: rider.capacity,
        active_orders: rider.active_orders,
        status: live?.is_online ? 'ONLINE' : 'OFFLINE',
        lat: live?.lat ?? rider.lat,
        lng: live?.lng ?? rider.lng,
        last_seen_at: live ? new Date(live.last_seen_at).toISOString() : null,
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/riders/:id/location (high-frequency pings every ~5s)
  router.post(
    '/api/riders/:id/location',
    requireAuth(config.jwtSecret),
    requireRoles('rider', 'admin'),
    validateBody(locationPingSchema),
    (req: AuthedRequest, res, next) => {
      try {
        const rider = resolveRiderAndAuthorize(db, req.params.id, req.user!);
        const { lat, lng, heading, speed_kmh, timestamp } = req.body as z.infer<
          typeof locationPingSchema
        >;

        let timestampMs: number | undefined;
        if (timestamp !== undefined) {
          if (typeof timestamp === 'number') {
            // Support both Unix seconds and Unix milliseconds
            timestampMs = timestamp < 1e12 ? timestamp * 1000 : timestamp;
          } else {
            const parsed = Date.parse(timestamp);
            if (!Number.isNaN(parsed)) timestampMs = parsed;
          }
        }

        const prevLoc = locationStore.getRiderLocation(rider.id);
        const wasOffline = !prevLoc || !prevLoc.is_online;

        const entry = locationStore.recordPing(rider.id, lat, lng, {
          heading: heading ?? null,
          speed_kmh: speed_kmh ?? null,
          timestampMs,
        });

        const isOnline = Date.now() - entry.last_seen_at <= config.riderOfflineAfterMs;

        // Broadcast live location + recalculated ETA to every active order carried by this rider
        const activeOrders = db.db
          .prepare(`SELECT * FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')`)
          .all(rider.id) as unknown as OrderRow[];

        for (const order of activeOrders) {
          const eta = etaService.computeEta(order);
          eventBus.publish({
            type: 'rider.location',
            order_id: order.id,
            rider_id: rider.id,
            restaurant_id: order.restaurant_id,
            timestamp: new Date().toISOString(),
            data: {
              rider_id: rider.id,
              lat: entry.lat,
              lng: entry.lng,
              heading: entry.heading,
              speed_kmh: entry.speed_kmh,
              eta,
            },
          });
          eventBus.publish({
            type: 'eta.update',
            order_id: order.id,
            rider_id: rider.id,
            timestamp: new Date().toISOString(),
            data: { ...eta },
          });
        }

        // If rider came online with available capacity, nudge async dispatch worker
        if (wasOffline && isOnline && rider.active_orders < rider.capacity) {
          dispatchWorker.enqueueUnassignedReady();
        }

        res.status(200).json({
          rider_id: rider.id,
          lat: entry.lat,
          lng: entry.lng,
          status: isOnline ? 'ONLINE' : 'OFFLINE',
          active_orders_tracked: activeOrders.length,
          last_seen_at: new Date(entry.last_seen_at).toISOString(),
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/riders/:id/offers (required test hook shape: {"offers": [{"offer_id", "order_id", ...}]})
  router.get(
    '/api/riders/:id/offers',
    requireAuth(config.jwtSecret),
    requireRoles('rider', 'admin'),
    (req: AuthedRequest, res, next) => {
      try {
        const rider = resolveRiderAndAuthorize(db, req.params.id, req.user!);
        const offers = dispatchService.getActiveOffersForRider(rider.id);
        res.json({ offers });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/riders/:id/offers/:offerId/accept
  router.post(
    '/api/riders/:id/offers/:offerId/accept',
    requireAuth(config.jwtSecret),
    requireRoles('rider', 'admin'),
    (req: AuthedRequest, res, next) => {
      try {
        const rider = resolveRiderAndAuthorize(db, req.params.id, req.user!);
        const { offer, order } = dispatchService.acceptOffer(
          rider.id,
          req.params.offerId,
          req.user!
        );
        res.status(200).json({
          accepted: true,
          offer_id: offer.id,
          order_id: order.id,
          rider_id: rider.id,
          is_batched: offer.is_batched === 1,
          batch_group_id: order.batch_group_id,
          order,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/riders/:id/offers/:offerId/reject
  router.post(
    '/api/riders/:id/offers/:offerId/reject',
    requireAuth(config.jwtSecret),
    requireRoles('rider', 'admin'),
    (req: AuthedRequest, res, next) => {
      try {
        const rider = resolveRiderAndAuthorize(db, req.params.id, req.user!);
        const result = dispatchService.rejectOffer(rider.id, req.params.offerId);
        // Immediately trigger async re-dispatch to next nearest rider
        dispatchWorker.enqueue(result.orderId);
        res.status(200).json({
          rejected: true,
          offer_id: result.offerId,
          order_id: result.orderId,
          rider_id: rider.id,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
