import crypto from 'node:crypto';
import path from 'node:path';
import cors from 'cors';
import express, { type Express } from 'express';
import swaggerUi from 'swagger-ui-express';
import { type AppConfig, loadConfig } from './config';
import { AppDatabase } from './db/database';
import { openApiSpec } from './docs/openapi';
import type { AuthedRequest } from './lib/auth';
import { errorHandler, formatErrorResponse } from './lib/errors';
import { Logger } from './lib/logger';
import { RateLimiter } from './lib/rateLimiter';
import { createAuthRoutes } from './routes/authRoutes';
import { createEvalRoutes } from './routes/evalRoutes';
import { createHealthRoutes } from './routes/healthRoutes';
import { createOrderRoutes } from './routes/orderRoutes';
import { createPaymentRoutes } from './routes/paymentRoutes';
import { createRiderRoutes } from './routes/riderRoutes';
import { createSupportRoutes } from './routes/supportRoutes';
import { DispatchService } from './services/dispatchService';
import { DispatchWorker } from './services/dispatchWorker';
import { EtaService } from './services/etaService';
import { OrderService } from './services/orderService';
import { PaymentService } from './services/paymentService';
import { SupportService } from './services/supportService';
import { SurgeService } from './services/surgeService';
import { EventBus } from './stores/eventBus';
import { LocationStore } from './stores/locationStore';

export interface TomatoApp {
  app: Express;
  config: AppConfig;
  db: AppDatabase;
  logger: Logger;
  eventBus: EventBus;
  locationStore: LocationStore;
  surgeService: SurgeService;
  etaService: EtaService;
  orderService: OrderService;
  paymentService: PaymentService;
  dispatchService: DispatchService;
  dispatchWorker: DispatchWorker;
  supportService: SupportService;
  rateLimiter: RateLimiter;
  startWorkers: () => void;
  shutdown: () => void;
}

export function createTomatoApp(overrides: Partial<AppConfig> = {}): TomatoApp {
  const config = loadConfig(overrides);
  const logger = new Logger(config.nodeEnv === 'test');
  const db = new AppDatabase(config.dbPath);
  const eventBus = new EventBus();
  const locationStore = new LocationStore(db, logger, {
    offlineAfterMs: config.riderOfflineAfterMs,
    flushIntervalMs: config.locationFlushIntervalMs,
    redisUrl: config.redisUrl,
  });
  const surgeService = new SurgeService(db, locationStore);
  const etaService = new EtaService(locationStore, surgeService, config.baseSpeedKmh);
  const orderService = new OrderService(db, eventBus, etaService, surgeService);
  const paymentService = new PaymentService(
    db,
    eventBus,
    orderService,
    config.paymentWebhookSecret,
    config.paymentWebhookToleranceSec
  );
  const dispatchService = new DispatchService(
    db,
    locationStore,
    eventBus,
    orderService,
    surgeService,
    config,
    logger
  );
  const dispatchWorker = new DispatchWorker(
    dispatchService,
    locationStore,
    eventBus,
    config,
    logger
  );
  const supportService = new SupportService(
    db,
    orderService,
    locationStore,
    etaService,
    surgeService,
    config
  );
  const rateLimiter = new RateLimiter({
    enabled: config.rateLimitEnabled,
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxRequests,
    locationMaxRequests: config.rateLimitLocationMaxRequests,
  });

  // Wire async queue callbacks (dispatch NEVER executes inside HTTP request handlers)
  orderService.setCallbacks({
    onOrderReady: (orderId) => dispatchWorker.enqueue(orderId),
    onRiderFreed: () => dispatchWorker.enqueueUnassignedReady(),
  });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(cors());

  // Request ID middleware
  app.use((req: AuthedRequest, res, next) => {
    const incoming = req.headers['x-request-id'];
    const requestId =
      typeof incoming === 'string' && incoming.trim()
        ? incoming.trim()
        : `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    next();
  });

  // Preserve exact raw body bytes for HMAC-SHA256 webhook signature verification
  app.use(
    express.json({
      limit: '2mb',
      verify: (req: AuthedRequest, _res, buf) => {
        req.rawBody = Buffer.from(buf);
      },
    })
  );

  // Rate limiting middleware (bonus feature)
  app.use(rateLimiter.middleware());

  // Static landing dashboard (optional frontend)
  const publicDir = path.join(process.cwd(), 'public');
  app.use(express.static(publicDir));

  // OpenAPI JSON + Swagger UI at /docs
  app.get('/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, {
      customSiteTitle: 'Tomato Dispatch API Docs',
    })
  );

  // Routes
  app.use(createHealthRoutes(db, locationStore, dispatchWorker));
  app.use(createAuthRoutes(db, config));
  app.use(createEvalRoutes(db, locationStore, config));
  app.use(createOrderRoutes(orderService, locationStore, etaService, eventBus, config));
  app.use(
    createRiderRoutes(
      db,
      locationStore,
      dispatchService,
      dispatchWorker,
      etaService,
      eventBus,
      config
    )
  );
  app.use(createPaymentRoutes(paymentService));
  app.use(
    createSupportRoutes(
      db,
      supportService,
      dispatchService,
      dispatchWorker,
      surgeService,
      locationStore,
      config
    )
  );

  // 404 handler in consistent error envelope
  app.use((req: AuthedRequest, res) => {
    res
      .status(404)
      .json(
        formatErrorResponse(
          'NOT_FOUND',
          `Route ${req.method} ${req.path} not found`,
          req.requestId || 'unknown'
        )
      );
  });

  // Global error handler
  app.use(errorHandler);

  const startWorkers = () => {
    locationStore.start();
    dispatchWorker.start();
  };

  const shutdown = () => {
    rateLimiter.stop();
    dispatchWorker.stop();
    locationStore.stop();
    db.close();
  };

  return {
    app,
    config,
    db,
    logger,
    eventBus,
    locationStore,
    surgeService,
    etaService,
    orderService,
    paymentService,
    dispatchService,
    dispatchWorker,
    supportService,
    rateLimiter,
    startWorkers,
    shutdown,
  };
}
