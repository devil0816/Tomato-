import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config';
import type { AppDatabase } from '../db/database';
import { type AuthedRequest, requireAuth, requireRoles } from '../lib/auth';
import { validateBody } from '../lib/validation';
import type { DispatchService } from '../services/dispatchService';
import type { DispatchWorker } from '../services/dispatchWorker';
import type { SupportService } from '../services/supportService';
import type { SurgeService } from '../services/surgeService';
import type { LocationStore } from '../stores/locationStore';

const supportAskSchema = z.object({
  question: z.string().min(1).max(1000),
  order_id: z.string().min(1).optional(),
});

export function createSupportRoutes(
  db: AppDatabase,
  supportService: SupportService,
  dispatchService: DispatchService,
  dispatchWorker: DispatchWorker,
  surgeService: SurgeService,
  locationStore: LocationStore,
  config: AppConfig
): Router {
  const router = Router();

  // POST /api/support/ask (M7 AI Support grounded via tool calls)
  router.post(
    '/api/support/ask',
    requireAuth(config.jwtSecret),
    validateBody(supportAskSchema),
    async (req: AuthedRequest, res, next) => {
      try {
        const { question, order_id } = req.body as z.infer<typeof supportAskSchema>;
        const result = await supportService.ask(req.user!, question, order_id);
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/ops/delays (ops delay classification report)
  router.get(
    '/api/ops/delays',
    requireAuth(config.jwtSecret),
    requireRoles('admin', 'restaurant'),
    (req, res) => {
      const limit = req.query.limit ? Number(req.query.limit) : 100;
      res.json(supportService.getOpsDelaySummary(Number.isFinite(limit) ? limit : 100));
    }
  );

  // GET /api/ops/metrics (live operational telemetry, surge & dispatch metrics)
  router.get('/api/ops/metrics', (_req, res) => {
    const orderCounts = db.db
      .prepare('SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status')
      .all() as Array<{ status: string; cnt: number }>;

    const ordersByStatus: Record<string, number> = {};
    for (const row of orderCounts) {
      ordersByStatus[row.status] = row.cnt;
    }

    const doubleAssignCheck = db.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED'
           GROUP BY order_id HAVING COUNT(*) > 1
         )`
      )
      .get() as { cnt: number };

    const overCapacityCheck = db.db
      .prepare(`SELECT COUNT(*) AS cnt FROM riders WHERE active_orders > capacity`)
      .get() as { cnt: number };

    res.json({
      orders_by_status: ordersByStatus,
      surge: surgeService.getSnapshot(),
      location_store: {
        online_riders: locationStore.countOnline(),
        ...locationStore.stats,
      },
      dispatch: {
        queue_depth: dispatchWorker.getQueueDepth(),
        worker_stats: dispatchWorker.stats,
        offers_created: dispatchService.stats.offersCreated,
        offers_accepted: dispatchService.stats.offersAccepted,
        offers_rejected: dispatchService.stats.offersRejected,
        offers_expired: dispatchService.stats.offersExpired,
        late_accepts_blocked: dispatchService.stats.lateAcceptsBlocked,
        capacity_conflicts_blocked: dispatchService.stats.capacityConflictsBlocked,
        double_assign_blocked: dispatchService.stats.doubleAssignBlocked,
        batched_offers_created: dispatchService.stats.batchedOffersCreated,
        batched_assignments: dispatchService.stats.batchedAssignments,
        latency: dispatchService.getDispatchLatencyStats(),
      },
      invariants: {
        double_assigned_orders: doubleAssignCheck.cnt,
        over_capacity_riders: overCapacityCheck.cnt,
      },
      timestamp: new Date().toISOString(),
    });
  });

  return router;
}
