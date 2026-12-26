import type { AppDatabase } from '../db/database';
import { round2 } from '../lib/geo';
import type { LocationStore } from '../stores/locationStore';

export interface SurgeSnapshot {
  multiplier: number;
  level: 'NORMAL' | 'ELEVATED' | 'HIGH' | 'PEAK';
  active_demand_orders: number;
  online_riders: number;
  available_capacity_slots: number;
  demand_supply_ratio: number;
  updated_at: string;
}

/**
 * Bonus: Surge-aware pricing & dispatch scoring service.
 * Calculates city-wide demand/supply ratio in real time using unassigned READY/ACCEPTED
 * orders vs available online rider capacity.
 */
export class SurgeService {
  private readonly db: AppDatabase;
  private readonly locationStore: LocationStore;

  constructor(db: AppDatabase, locationStore: LocationStore) {
    this.db = db;
    this.locationStore = locationStore;
  }

  public getSnapshot(): SurgeSnapshot {
    const demandRow = this.db.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM orders WHERE status IN ('READY', 'ACCEPTED') AND rider_id IS NULL`
      )
      .get() as { cnt: number };

    const activeDemand = demandRow.cnt;
    const onlineRiders = this.locationStore.countOnline();

    const capRow = this.db.db
      .prepare(
        `SELECT COALESCE(SUM(MAX(0, capacity - active_orders)), 0) AS slots
         FROM riders WHERE status = 'ONLINE'`
      )
      .get() as { slots: number };

    const availableSlots = Math.max(capRow.slots, onlineRiders > 0 ? 1 : 0);
    const ratio = availableSlots > 0 ? activeDemand / availableSlots : activeDemand > 0 ? 4 : 0;

    let multiplier = 1.0;
    let level: SurgeSnapshot['level'] = 'NORMAL';

    if (ratio >= 2.5) {
      multiplier = Math.min(2.5, round2(1.0 + ratio * 0.45));
      level = 'PEAK';
    } else if (ratio >= 1.5) {
      multiplier = round2(1.0 + (ratio - 0.5) * 0.45);
      level = 'HIGH';
    } else if (ratio >= 0.8) {
      multiplier = round2(1.0 + (ratio - 0.5) * 0.35);
      level = 'ELEVATED';
    }

    multiplier = Math.max(1.0, Math.min(2.5, multiplier));

    return {
      multiplier,
      level,
      active_demand_orders: activeDemand,
      online_riders: onlineRiders,
      available_capacity_slots: availableSlots,
      demand_supply_ratio: round2(ratio),
      updated_at: new Date().toISOString(),
    };
  }
}
