import dotenv from 'dotenv';

dotenv.config();

function envBool(key: string, defaultValue: boolean): boolean {
  const val = process.env[key];
  if (val === undefined || val === '') return defaultValue;
  return val === 'true' || val === '1' || val === 'yes';
}

function envNum(key: string, defaultValue: number): number {
  const val = process.env[key];
  if (val === undefined || val === '') return defaultValue;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  dbPath: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  paymentWebhookSecret: string;
  paymentWebhookToleranceSec: number;
  enableEvalHooks: boolean;
  dispatchInitialRadiusKm: number;
  dispatchMaxRadiusKm: number;
  offerTimeoutMs: number;
  riderOfflineAfterMs: number;
  locationFlushIntervalMs: number;
  dispatchRetryIntervalMs: number;
  offerSweepIntervalMs: number;
  riderSweepIntervalMs: number;
  rateLimitEnabled: boolean;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
  rateLimitLocationMaxRequests: number;
  batchingEnabled: boolean;
  batchPickupRadiusKm: number;
  batchDropoffDetourKm: number;
  baseSpeedKmh: number;
  redisUrl?: string;
  geminiApiKey?: string;
  geminiModel: string;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: envNum('PORT', 3000),
    nodeEnv: process.env.NODE_ENV || 'development',
    dbPath: process.env.DB_PATH || './data/tomato.db',
    jwtSecret: process.env.JWT_SECRET || 'tomato_dev_jwt_secret_change_in_production',
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    paymentWebhookToleranceSec: envNum('PAYMENT_WEBHOOK_TOLERANCE_SEC', 300),
    enableEvalHooks: envBool('ENABLE_EVAL_HOOKS', true),
    dispatchInitialRadiusKm: envNum('DISPATCH_INITIAL_RADIUS_KM', 5),
    dispatchMaxRadiusKm: envNum('DISPATCH_MAX_RADIUS_KM', 20),
    offerTimeoutMs: envNum('OFFER_TIMEOUT_MS', 30000),
    riderOfflineAfterMs: envNum('RIDER_OFFLINE_AFTER_MS', 60000),
    locationFlushIntervalMs: envNum('LOCATION_FLUSH_INTERVAL_MS', 1500),
    dispatchRetryIntervalMs: envNum('DISPATCH_RETRY_INTERVAL_MS', 2000),
    offerSweepIntervalMs: envNum('OFFER_SWEEP_INTERVAL_MS', 500),
    riderSweepIntervalMs: envNum('RIDER_SWEEP_INTERVAL_MS', 5000),
    rateLimitEnabled: envBool('RATE_LIMIT_ENABLED', true),
    rateLimitWindowMs: envNum('RATE_LIMIT_WINDOW_MS', 60000),
    rateLimitMaxRequests: envNum('RATE_LIMIT_MAX_REQUESTS', 600),
    rateLimitLocationMaxRequests: envNum('RATE_LIMIT_LOCATION_MAX_REQUESTS', 2000),
    batchingEnabled: envBool('BATCHING_ENABLED', true),
    batchPickupRadiusKm: envNum('BATCH_PICKUP_RADIUS_KM', 1.0),
    batchDropoffDetourKm: envNum('BATCH_DROPOFF_DETOUR_KM', 2.5),
    baseSpeedKmh: envNum('BASE_SPEED_KMH', 25),
    redisUrl: process.env.REDIS_URL || undefined,
    geminiApiKey: process.env.GEMINI_API_KEY || undefined,
    geminiModel: process.env.GEMINI_MODEL || 'gemini-2.0-flash',
    ...overrides,
  };
}
