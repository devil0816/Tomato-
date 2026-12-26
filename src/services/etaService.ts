import { haversineKm, round2 } from '../lib/geo';
import type { LocationStore } from '../stores/locationStore';
import type { OrderEta, OrderRow } from '../types';
import type { SurgeService } from './surgeService';

export class EtaService {
  private readonly locationStore: LocationStore;
  private readonly surgeService: SurgeService;
  private readonly baseSpeedKmh: number;

  constructor(locationStore: LocationStore, surgeService: SurgeService, baseSpeedKmh = 25) {
    this.locationStore = locationStore;
    this.surgeService = surgeService;
    this.baseSpeedKmh = baseSpeedKmh;
  }

  /**
   * Computes a live ETA for an order based on its current state, live rider coordinates,
   * remaining trip phase (TO_PICKUP vs TO_DROPOFF), and current surge/traffic factor.
   */
  public computeEta(order: OrderRow, now = Date.now()): OrderEta {
    const surge = this.surgeService.getSnapshot();
    // Slight speed reduction during high surge to reflect urban traffic saturation
    const trafficFactor = Math.max(0.65, 1 - (surge.multiplier - 1) * 0.22);
    const effectiveSpeedKmh = this.baseSpeedKmh * trafficFactor;

    const restToDropKm = haversineKm(
      { lat: order.pickup_lat, lng: order.pickup_lng },
      { lat: order.dropoff_lat, lng: order.dropoff_lng }
    );

    if (order.status === 'DELIVERED') {
      return {
        eta_seconds: 0,
        eta_minutes: 0,
        distance_remaining_km: 0,
        phase: 'DELIVERED',
        estimated_arrival_at: order.delivered_at ? new Date(order.delivered_at).toISOString() : null,
        surge_multiplier: surge.multiplier,
        updated_at: new Date(now).toISOString(),
      };
    }

    if (order.status === 'CANCELLED') {
      return {
        eta_seconds: 0,
        eta_minutes: 0,
        distance_remaining_km: 0,
        phase: 'CANCELLED',
        estimated_arrival_at: null,
        surge_multiplier: surge.multiplier,
        updated_at: new Date(now).toISOString(),
      };
    }

    const riderLoc = order.rider_id ? this.locationStore.getRiderLocation(order.rider_id) : null;

    let etaSeconds: number;
    let distanceRemainingKm: number;
    let phase: OrderEta['phase'];

    if (order.status === 'PICKED_UP') {
      phase = 'TO_DROPOFF';
      distanceRemainingKm = riderLoc
        ? haversineKm(
            { lat: riderLoc.lat, lng: riderLoc.lng },
            { lat: order.dropoff_lat, lng: order.dropoff_lng }
          )
        : restToDropKm;
      const transitSec = (distanceRemainingKm / effectiveSpeedKmh) * 3600;
      const dropoffBufferSec = 60;
      etaSeconds = Math.max(30, Math.round(transitSec + dropoffBufferSec));
    } else if (order.status === 'READY' && order.rider_id) {
      phase = 'TO_PICKUP';
      const riderToRestKm = riderLoc
        ? haversineKm(
            { lat: riderLoc.lat, lng: riderLoc.lng },
            { lat: order.pickup_lat, lng: order.pickup_lng }
          )
        : 1.5;
      distanceRemainingKm = riderToRestKm + restToDropKm;
      const toPickupSec = (riderToRestKm / effectiveSpeedKmh) * 3600;
      const handoverBufferSec = 90;
      const toDropoffSec = (restToDropKm / effectiveSpeedKmh) * 3600;
      etaSeconds = Math.max(60, Math.round(toPickupSec + handoverBufferSec + toDropoffSec));
    } else if (order.status === 'READY') {
      phase = 'AWAITING_RIDER';
      const estimatedRiderPickupKm = 2.0 * surge.multiplier;
      distanceRemainingKm = estimatedRiderPickupKm + restToDropKm;
      const dispatchWaitSec = Math.round(45 * surge.multiplier);
      const transitSec = (distanceRemainingKm / effectiveSpeedKmh) * 3600;
      etaSeconds = Math.round(dispatchWaitSec + transitSec + 120);
    } else {
      // PLACED or ACCEPTED: include remaining restaurant prep time
      phase = 'PREPARING';
      const prepStart = order.accepted_at ?? order.created_at;
      const elapsedPrepSec = Math.max(0, (now - prepStart) / 1000);
      const remainingPrepSec = Math.max(60, order.prep_time_min * 60 - elapsedPrepSec);
      const avgPickupKm = 1.5;
      distanceRemainingKm = restToDropKm;
      const transitSec = ((avgPickupKm + restToDropKm) / effectiveSpeedKmh) * 3600;
      etaSeconds = Math.round(remainingPrepSec + transitSec + 90);
    }

    return {
      eta_seconds: etaSeconds,
      eta_minutes: Math.max(1, Math.ceil(etaSeconds / 60)),
      distance_remaining_km: round2(distanceRemainingKm),
      phase,
      estimated_arrival_at: new Date(now + etaSeconds * 1000).toISOString(),
      surge_multiplier: surge.multiplier,
      updated_at: new Date(now).toISOString(),
    };
  }
}
