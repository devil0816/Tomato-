import Redis from 'ioredis';
import type { AppDatabase } from '../db/database';
import { cellsInRadius, GRID_CELL_DEG, gridCellCoords, gridCellKey, haversineKm } from '../lib/geo';
import type { Logger } from '../lib/logger';
import type { NearbyRider, RiderLocationEntry } from '../types';

export interface LocationStoreOptions {
  offlineAfterMs: number;
  flushIntervalMs: number;
  redisUrl?: string;
}

const REDIS_GEO_KEY = 'tomato:riders:geo';
const REDIS_HEARTBEAT_KEY = 'tomato:riders:last_seen';

/**
 * High-frequency rider location store with:
 * - O(1) writes into an in-memory spatial grid (geohash-equivalent cell index)
 * - Write-behind batch persistence to SQLite (avoids 200+ sync commits/sec under peak load)
 * - Sub-millisecond nearest-rider radius queries with lazy + swept 60s offline expiry
 * - Optional Redis GEO + heartbeat sorted-set mirror when REDIS_URL is configured
 */
export class LocationStore {
  private readonly riders = new Map<string, RiderLocationEntry>();
  private readonly riderCell = new Map<string, string>();
  private readonly cells = new Map<string, Set<string>>();
  private readonly dirty = new Set<string>();
  private readonly offlineAfterMs: number;
  private readonly flushIntervalMs: number;
  private readonly db: AppDatabase;
  private readonly logger: Logger;
  private redis: Redis | null = null;
  private flushTimer: NodeJS.Timeout | null = null;

  public stats = {
    pingsReceived: 0,
    flushesExecuted: 0,
    rowsFlushed: 0,
    offlineTransitions: 0,
  };

  constructor(db: AppDatabase, logger: Logger, options: LocationStoreOptions) {
    this.db = db;
    this.logger = logger;
    this.offlineAfterMs = options.offlineAfterMs;
    this.flushIntervalMs = options.flushIntervalMs;

    if (options.redisUrl) {
      try {
        this.redis = new Redis(options.redisUrl, {
          lazyConnect: true,
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false,
        });
        this.redis.on('error', (err) => {
          this.logger.warn('Redis GEO mirror error (falling back to in-memory grid)', {
            error: err.message,
          });
        });
        this.redis.connect().catch(() => {
          this.redis = null;
        });
      } catch {
        this.redis = null;
      }
    }
  }

  public start(): void {
    this.hydrateFromDb();
    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => this.flushDirty(), this.flushIntervalMs);
      this.flushTimer.unref?.();
    }
  }

  public stop(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushDirty();
    if (this.redis) {
      this.redis.disconnect();
      this.redis = null;
    }
  }

  /**
   * Restores recently active riders into the spatial index on server boot.
   */
  public hydrateFromDb(): void {
    const cutoff = Date.now() - this.offlineAfterMs;
    const rows = this.db.db
      .prepare(
        `SELECT id, lat, lng, heading, speed_kmh, last_seen_at
         FROM riders
         WHERE lat IS NOT NULL AND lng IS NOT NULL AND last_seen_at IS NOT NULL AND last_seen_at > ?`
      )
      .all(cutoff) as Array<{
        id: string;
        lat: number;
        lng: number;
        heading: number | null;
        speed_kmh: number | null;
        last_seen_at: number;
      }>;

    for (const r of rows) {
      this.indexEntry({
        rider_id: r.id,
        lat: r.lat,
        lng: r.lng,
        heading: r.heading,
        speed_kmh: r.speed_kmh,
        last_seen_at: r.last_seen_at,
      });
    }
  }

  private indexEntry(entry: RiderLocationEntry): void {
    const [li, gi] = gridCellCoords(entry.lat, entry.lng, GRID_CELL_DEG);
    const newCell = gridCellKey(li, gi);
    const oldCell = this.riderCell.get(entry.rider_id);

    if (oldCell && oldCell !== newCell) {
      const prevSet = this.cells.get(oldCell);
      if (prevSet) {
        prevSet.delete(entry.rider_id);
        if (prevSet.size === 0) this.cells.delete(oldCell);
      }
    }

    let targetSet = this.cells.get(newCell);
    if (!targetSet) {
      targetSet = new Set();
      this.cells.set(newCell, targetSet);
    }
    targetSet.add(entry.rider_id);
    this.riderCell.set(entry.rider_id, newCell);
    this.riders.set(entry.rider_id, entry);
  }

  private removeEntry(riderId: string): void {
    const cell = this.riderCell.get(riderId);
    if (cell) {
      const set = this.cells.get(cell);
      if (set) {
        set.delete(riderId);
        if (set.size === 0) this.cells.delete(cell);
      }
      this.riderCell.delete(riderId);
    }
    this.riders.delete(riderId);
  }

  /**
   * Records a high-frequency rider location ping in O(1) time.
   * Writes immediately to the spatial index and marks dirty for batched DB persistence.
   */
  public recordPing(
    riderId: string,
    lat: number,
    lng: number,
    options: { heading?: number | null; speed_kmh?: number | null; timestampMs?: number } = {}
  ): RiderLocationEntry {
    const now = options.timestampMs ?? Date.now();
    const entry: RiderLocationEntry = {
      rider_id: riderId,
      lat,
      lng,
      heading: options.heading ?? null,
      speed_kmh: options.speed_kmh ?? null,
      last_seen_at: now,
    };

    this.stats.pingsReceived++;

    // Always store the latest ping; readers filter out stale entries by timestamp
    this.indexEntry(entry);
    this.dirty.add(riderId);

    // Write stale pings to SQLite now, so an older "fresh" row can't survive
    if (now < Date.now() - this.offlineAfterMs) {
      this.persistImmediately(riderId);
    }

    // Non-blocking Redis GEO + heartbeat mirror when enabled
    if (this.redis && this.redis.status === 'ready') {
      this.redis
        .pipeline()
        .geoadd(REDIS_GEO_KEY, lng, lat, riderId)
        .zadd(REDIS_HEARTBEAT_KEY, now, riderId)
        .exec()
        .catch(() => undefined);
    }

    return entry;
  }

  /**
   * Forces an immediate write of a specific rider's current ping to SQLite
   * (useful for tests or actor seeding).
   */
  public persistImmediately(riderId: string): void {
    const entry = this.riders.get(riderId);
    if (!entry) return;
    const isOnline = Date.now() - entry.last_seen_at <= this.offlineAfterMs;
    this.db.db
      .prepare(
        `UPDATE riders
         SET lat = ?, lng = ?, heading = ?, speed_kmh = ?, last_seen_at = ?, status = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        entry.lat,
        entry.lng,
        entry.heading,
        entry.speed_kmh,
        entry.last_seen_at,
        isOnline ? 'ONLINE' : 'OFFLINE',
        Date.now(),
        riderId
      );
    this.dirty.delete(riderId);
  }

  /**
   * Write-behind batch flush of dirty rider locations inside one SQLite transaction.
   */
  public flushDirty(): number {
    if (this.dirty.size === 0) return 0;
    const ids = Array.from(this.dirty);
    this.dirty.clear();
    const now = Date.now();
    const cutoff = now - this.offlineAfterMs;

    let flushed = 0;
    this.db.transaction(() => {
      const stmt = this.db.db.prepare(
        `UPDATE riders
         SET lat = ?, lng = ?, heading = ?, speed_kmh = ?, last_seen_at = ?, status = ?, updated_at = ?
         WHERE id = ?`
      );
      for (const id of ids) {
        const entry = this.riders.get(id);
        if (!entry) continue;
        const status = entry.last_seen_at > cutoff ? 'ONLINE' : 'OFFLINE';
        const res = stmt.run(
          entry.lat,
          entry.lng,
          entry.heading,
          entry.speed_kmh,
          entry.last_seen_at,
          status,
          now,
          id
        );
        if (res.changes > 0) flushed++;
      }
    });

    if (flushed > 0) {
      this.stats.flushesExecuted++;
      this.stats.rowsFlushed += flushed;
    }
    return flushed;
  }

  /**
   * Returns a rider's latest location entry (even if stale, so callers can inspect staleness).
   */
  public getRiderLocation(riderId: string): (RiderLocationEntry & { is_online: boolean }) | null {
    const now = Date.now();
    const inMem = this.riders.get(riderId);
    if (inMem) {
      return {
        ...inMem,
        is_online: now - inMem.last_seen_at <= this.offlineAfterMs,
      };
    }
    const row = this.db.db
      .prepare(
        `SELECT id, lat, lng, heading, speed_kmh, last_seen_at FROM riders WHERE id = ?`
      )
      .get(riderId) as
      | {
        id: string;
        lat: number | null;
        lng: number | null;
        heading: number | null;
        speed_kmh: number | null;
        last_seen_at: number | null;
      }
      | undefined;
    if (!row || row.lat === null || row.lng === null || row.last_seen_at === null) {
      return null;
    }
    return {
      rider_id: row.id,
      lat: row.lat,
      lng: row.lng,
      heading: row.heading,
      speed_kmh: row.speed_kmh,
      last_seen_at: row.last_seen_at,
      is_online: now - row.last_seen_at <= this.offlineAfterMs,
    };
  }

  /**
   * Finds all online riders within radiusKm of (lat, lng), sorted by Haversine distance ascending.
   * Lazily filters out riders silent longer than offlineAfterMs (60s).
   */
  public findNearby(lat: number, lng: number, radiusKm: number, limit = 50): NearbyRider[] {
    const now = Date.now();
    const cutoff = now - this.offlineAfterMs;
    const cellKeys = cellsInRadius(lat, lng, radiusKm, GRID_CELL_DEG);

    const results: NearbyRider[] = [];
    const seen = new Set<string>();
    const staleIds: string[] = [];

    // Optimization: when the search circle covers more cells than exist in memory
    // (e.g. expanding 20km radius over a sparse city), iterate active cells directly
    // instead of probing 1,400+ empty hash buckets.
    const buckets: Iterable<Set<string>> =
      cellKeys.length > this.cells.size * 2
        ? this.cells.values()
        : (function* (cellsMap: Map<string, Set<string>>) {
            for (const key of cellKeys) {
              const b = cellsMap.get(key);
              if (b) yield b;
            }
          })(this.cells);

    for (const bucket of buckets) {
      for (const riderId of bucket) {
        if (seen.has(riderId)) continue;
        seen.add(riderId);
        const entry = this.riders.get(riderId);
        if (!entry) continue;
        if (entry.last_seen_at <= cutoff) {
          staleIds.push(riderId);
          continue;
        }
        const dist = haversineKm({ lat, lng }, { lat: entry.lat, lng: entry.lng });
        if (dist <= radiusKm) {
          results.push({
            rider_id: entry.rider_id,
            lat: entry.lat,
            lng: entry.lng,
            distance_km: dist,
            last_seen_at: entry.last_seen_at,
          });
        }
      }
    }

    for (const staleId of staleIds) {
      this.removeEntry(staleId);
    }

    results.sort((a, b) => a.distance_km - b.distance_km);
    return results.slice(0, limit);
  }

  /**
   * Marks riders silent for longer than offlineAfterMs as OFFLINE in memory & SQLite.
   * Returns IDs of riders transitioned to OFFLINE.
   */
  public sweepStaleRiders(now = Date.now()): string[] {
    const cutoff = now - this.offlineAfterMs;
    const evicted: string[] = [];

    for (const [riderId, entry] of this.riders.entries()) {
      if (entry.last_seen_at <= cutoff) {
        this.removeEntry(riderId);
        this.dirty.delete(riderId);
        evicted.push(riderId);
      }
    }

    // Flush dirty before bulk DB offline update so stale entries don't overwrite DB back to ONLINE
    this.flushDirty();

    const dbStale = this.db.db
      .prepare(
        `SELECT id FROM riders WHERE status = 'ONLINE' AND (last_seen_at IS NULL OR last_seen_at <= ?)`
      )
      .all(cutoff) as Array<{ id: string }>;

    const allOfflineIds = Array.from(new Set([...evicted, ...dbStale.map((r) => r.id)]));

    if (allOfflineIds.length > 0) {
      this.db.db
        .prepare(
          `UPDATE riders SET status = 'OFFLINE', updated_at = ?
           WHERE status = 'ONLINE' AND (last_seen_at IS NULL OR last_seen_at <= ?)`
        )
        .run(now, cutoff);

      this.stats.offlineTransitions += allOfflineIds.length;

      if (this.redis && this.redis.status === 'ready') {
        this.redis
          .pipeline()
          .zrem(REDIS_GEO_KEY, ...allOfflineIds)
          .zrem(REDIS_HEARTBEAT_KEY, ...allOfflineIds)
          .exec()
          .catch(() => undefined);
      }
    }

    return allOfflineIds;
  }

  /**
   * Counts currently online riders in the spatial store (not stale).
   */
  public countOnline(now = Date.now()): number {
    const cutoff = now - this.offlineAfterMs;
    let count = 0;
    for (const entry of this.riders.values()) {
      if (entry.last_seen_at > cutoff) count++;
    }
    return count;
  }
}