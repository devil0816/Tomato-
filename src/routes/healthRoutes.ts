import { Router } from 'express';
import type { AppDatabase } from '../db/database';
import type { DispatchWorker } from '../services/dispatchWorker';
import type { LocationStore } from '../stores/locationStore';

export function createHealthRoutes(
  db: AppDatabase,
  locationStore: LocationStore,
  dispatchWorker: DispatchWorker
): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'tomato-dispatch-backend',
      uptime_seconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/ready', (_req, res) => {
    const dbOk = db.ping();
    res.status(dbOk ? 200 : 503).json({
      status: dbOk ? 'ready' : 'not_ready',
      database: dbOk ? 'connected' : 'disconnected',
      online_riders: locationStore.countOnline(),
      dispatch_queue_depth: dispatchWorker.getQueueDepth(),
      timestamp: new Date().toISOString(),
    });
  });

  return router;
}
