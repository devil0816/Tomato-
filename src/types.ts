export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';

export type RiderStatus = 'ONLINE' | 'OFFLINE';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface AuthUser {
  id: string;
  role: UserRole;
  email: string;
  name: string;
}

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: UserRole;
  name: string;
  created_at: number;
}

export interface RestaurantRow {
  id: string;
  owner_id: string;
  name: string;
  lat: number;
  lng: number;
  prep_time_min: number;
  created_at: number;
}

export interface RiderRow {
  id: string;
  user_id: string;
  name: string;
  capacity: number;
  active_orders: number;
  status: RiderStatus;
  lat: number | null;
  lng: number | null;
  heading: number | null;
  speed_kmh: number | null;
  last_seen_at: number | null;
  updated_at: number;
}

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items_json: string;
  subtotal: number;
  surge_multiplier: number;
  delivery_fee: number;
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  dropoff_address: string | null;
  prep_time_min: number;
  estimated_eta_sec: number | null;
  cancel_reason: string | null;
  cancelled_by: string | null;
  assignment_version: number;
  batch_group_id: string | null;
  created_at: number;
  paid_at: number | null;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  updated_at: number;
}

export interface DispatchOfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_km: number;
  score: number;
  is_batched: number;
  paired_order_id: string | null;
  batch_detour_km: number | null;
  radius_km: number;
  attempt_number: number;
  created_at: number;
  expires_at: number;
  responded_at: number | null;
}

export interface OrderEventRow {
  id: number;
  order_id: string;
  from_status: string | null;
  to_status: string;
  actor_id: string | null;
  actor_role: string | null;
  metadata_json: string | null;
  created_at: number;
}

export interface PaymentEventRow {
  event_id: string;
  order_id: string;
  event_type: string;
  amount: number;
  raw_payload: string;
  processed_at: number;
}

export interface DelayClassificationRow {
  id: number;
  order_id: string;
  reason_code: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  summary: string;
  evidence_json: string;
  created_at: number;
}

export interface OrderEta {
  eta_seconds: number;
  eta_minutes: number;
  distance_remaining_km: number;
  phase: 'PREPARING' | 'AWAITING_RIDER' | 'TO_PICKUP' | 'TO_DROPOFF' | 'DELIVERED' | 'CANCELLED';
  estimated_arrival_at: string | null;
  surge_multiplier: number;
  updated_at: string;
}

export interface PublicOrder {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items: OrderItem[];
  subtotal: number;
  surge_multiplier: number;
  delivery_fee: number;
  total: number;
  pickup: LatLng;
  dropoff: LatLng & { address?: string | null };
  eta: OrderEta | null;
  batch_group_id: string | null;
  cancel_reason: string | null;
  assignment_version: number;
  timestamps: {
    created_at: string;
    paid_at: string | null;
    accepted_at: string | null;
    ready_at: string | null;
    assigned_at: string | null;
    picked_up_at: string | null;
    delivered_at: string | null;
    cancelled_at: string | null;
    updated_at: string;
  };
}

export interface RiderLocationEntry {
  rider_id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number | null;
  last_seen_at: number;
}

export interface NearbyRider {
  rider_id: string;
  lat: number;
  lng: number;
  distance_km: number;
  last_seen_at: number;
}

export type RealtimeEventType =
  | 'order.created'
  | 'order.status'
  | 'order.payment'
  | 'order.assigned'
  | 'dispatch.offer_created'
  | 'dispatch.offer_expired'
  | 'dispatch.offer_rejected'
  | 'dispatch.no_rider'
  | 'rider.location'
  | 'rider.offline'
  | 'eta.update';

export interface RealtimeEvent {
  type: RealtimeEventType;
  order_id?: string;
  rider_id?: string;
  restaurant_id?: string;
  timestamp: string;
  data: Record<string, unknown>;
}
