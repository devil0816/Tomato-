import type { AppConfig } from '../config';
import type { Logger } from '../lib/logger';
import type { EventBus } from '../stores/eventBus';
import type { LocationStore } from '../stores/locationStore';
import type { DispatchService } from './dispatchService';

/**
 * Async queue-driven dispatch worker.
 *
 * Guarantees that dispatch NEVER executes synchronously inside an HTTP request handler:
 * - enqueue(orderId) pushes onto an async FIFO queue and schedules drain via setImmediate
 * - Offer expiry sweeper runs on a tight interval and re-enqueues expired orders
 * - Retry loop picks up unassigned READY orders whenever riders come online or finish deliveries
 * - Stale rider sweeper enforces 60s offline detection continuously
 */
export class DispatchWorker {
  private readonly dispatchService: DispatchService;
  private readonly locationStore: LocationStore;
  private readonly eventBus: EventBus;
  private readonly config: AppConfig;
  private readonly logger: Logger;

  private readonly queue: string[] = [];
  private readonly queuedSet = new Set<string>();
  private readonly inFlight = new Set<string>();
  private draining = false;
  private drainScheduled = false;
  private running = false;

  private offerSweepTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private riderSweepTimer: NodeJS.Timeout | null = null;

  public stats = {
    jobsEnqueued: 0,
    jobsProcessed: 0,
    queueHighWaterMark: 0,
  };

  constructor(
    dispatchService: DispatchService,
    locationStore: LocationStore,
    eventBus: EventBus,
    config: AppConfig,
    logger: Logger
  ) {
    this.dispatchService = dispatchService;
    this.locationStore = locationStore;
    this.eventBus = eventBus;
    this.config = config;
    this.logger = logger;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;

    // Recover any waiting READY orders on startup
    this.enqueueUnassignedReady();

    this.offerSweepTimer = setInterval(() => {
      try {
        const redispatchIds = this.dispatchService.expireOverdueOffers();
        for (const orderId of redispatchIds) {
          this.enqueue(orderId);
        }
      } catch (err) {
        this.logger.error('Offer expiry sweep error', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }, this.config.offerSweepIntervalMs);
    this.offerSweepTimer.unref?.();

    this.retryTimer = setInterval(() => {
      try {
        this.enqueueUnassignedReady();
      } catch (err) {
        this.logger.error('Dispatch retry sweep error', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }, this.config.dispatchRetryIntervalMs);
    this.retryTimer.unref?.();

    this.riderSweepTimer = setInterval(() => {
      try {
        const offlined = this.locationStore.sweepStaleRiders();
        for (const riderId of offlined) {
          this.eventBus.publish({
            type: 'rider.offline',
            rider_id: riderId,
            timestamp: new Date().toISOString(),
            data: { reason: 'heartbeat_timeout' },
          });
        }
      } catch (err) {
        this.logger.error('Stale rider sweep error', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }, this.config.riderSweepIntervalMs);
    this.riderSweepTimer.unref?.();

    this.logger.info('Async dispatch worker started', {
      offer_timeout_ms: this.config.offerTimeoutMs,
      rider_offline_after_ms: this.config.riderOfflineAfterMs,
      offer_sweep_interval_ms: this.config.offerSweepIntervalMs,
    });
  }

  public stop(): void {
    this.running = false;
    if (this.offerSweepTimer) {
      clearInterval(this.offerSweepTimer);
      this.offerSweepTimer = null;
    }
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.riderSweepTimer) {
      clearInterval(this.riderSweepTimer);
      this.riderSweepTimer = null;
    }
  }

  /**
   * Non-blocking enqueue. Always returns immediately; processing happens asynchronously.
   */
  public enqueue(orderId: string): void {
    if (this.queuedSet.has(orderId) || this.inFlight.has(orderId)) return;
    this.queue.push(orderId);
    this.queuedSet.add(orderId);
    this.stats.jobsEnqueued++;
    if (this.queue.length > this.stats.queueHighWaterMark) {
      this.stats.queueHighWaterMark = this.queue.length;
    }
    this.scheduleDrain();
  }

  public enqueueUnassignedReady(): number {
    const waiting = this.dispatchService.findUnassignedReadyOrders();
    for (const orderId of waiting) {
      this.enqueue(orderId);
    }
    return waiting.length;
  }

  public getQueueDepth(): number {
    return this.queue.length;
  }

  private scheduleDrain(): void {
    if (this.drainScheduled || this.draining || !this.running) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      this.drain();
    });
  }

  private drain(): void {
    if (this.draining || !this.running) return;
    this.draining = true;

    try {
      // Process up to 15 jobs per event-loop slice so HTTP requests (accepts, pings, SSE)
      // stay snappy even during huge bursts of 300+ simultaneous READY orders.
      let processedInSlice = 0;
      while (this.queue.length > 0 && this.running && processedInSlice < 15) {
        const orderId = this.queue.shift()!;
        this.queuedSet.delete(orderId);
        this.inFlight.add(orderId);
        processedInSlice++;
        try {
          const result = this.dispatchService.dispatchOrder(orderId);
          this.stats.jobsProcessed++;
          if (result.outcome === 'OFFER_CREATED') {
            this.logger.debug('Async dispatch created offer', {
              order_id: orderId,
              offer_id: result.offer?.id,
              rider_id: result.offer?.rider_id,
              distance_km: result.offer?.distance_km,
            });
          } else if (
            result.outcome === 'NO_RIDER_AVAILABLE' &&
            result.reason?.includes('currently at')
          ) {
            // Fleet is temporarily saturated; clear remaining queue burst so we don't spin.
            // onRiderFreed / retryTimer will immediately re-enqueue waiting READY orders.
            this.queue.length = 0;
            this.queuedSet.clear();
            break;
          }
        } catch (err) {
          this.logger.error('Dispatch worker job error', {
            order_id: orderId,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          this.inFlight.delete(orderId);
        }
      }
    } finally {
      this.draining = false;
      if (this.queue.length > 0 && this.running) {
        this.scheduleDrain();
      }
    }
  }
}
