import { AppError } from '../lib/errors';
import type { OrderStatus, PaymentStatus, UserRole } from '../types';

export const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const TERMINAL_STATES: ReadonlySet<OrderStatus> = new Set(['DELIVERED', 'CANCELLED']);

export interface TransitionCheckInput {
  from: OrderStatus;
  to: OrderStatus;
  role: UserRole;
  paymentStatus: PaymentStatus;
  hasAssignedRider: boolean;
}

export interface TransitionCheckResult {
  allowed: boolean;
  idempotent?: boolean;
}

/**
 * Enforces the Tomato order state machine:
 *   PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 * Cancellation is only permitted before PICKED_UP.
 * Accepting requires payment_status === 'SUCCEEDED'.
 */
export function assertLegalTransition(input: TransitionCheckInput): TransitionCheckResult {
  const { from, to, role, paymentStatus, hasAssignedRider } = input;

  // Idempotent re-accept: when payment webhook already auto-accepted the order
  // and the restaurant subsequently sends ACCEPTED.
  if (from === 'ACCEPTED' && to === 'ACCEPTED' && paymentStatus === 'SUCCEEDED') {
    if (role !== 'restaurant' && role !== 'admin') {
      throw AppError.forbidden(
        'FORBIDDEN_ROLE',
        `Role '${role}' cannot accept orders`
      );
    }
    return { allowed: true, idempotent: true };
  }

  if (from === to) {
    throw AppError.conflict(
      'INVALID_TRANSITION',
      `Order is already in state '${from}'`,
      { from, to, allowed_next: ALLOWED_TRANSITIONS[from] }
    );
  }

  const allowedNext = ALLOWED_TRANSITIONS[from];
  if (!allowedNext.includes(to)) {
    const reason =
      TERMINAL_STATES.has(from)
        ? `Order is in terminal state '${from}' and cannot transition to '${to}'`
        : from === 'PICKED_UP' && to === 'CANCELLED'
          ? 'Cannot cancel an order after it has been picked up'
          : `Illegal state transition from '${from}' to '${to}'`;

    throw AppError.conflict('INVALID_TRANSITION', reason, {
      from,
      to,
      allowed_next: allowedNext,
    });
  }

  // Payment gate: order cannot be accepted until payment has succeeded
  if (to === 'ACCEPTED' && paymentStatus !== 'SUCCEEDED') {
    throw AppError.conflict(
      'PAYMENT_REQUIRED',
      'Order cannot be accepted before payment has succeeded',
      { payment_status: paymentStatus }
    );
  }

  // Role guards per target transition
  if (to === 'ACCEPTED') {
    if (role !== 'restaurant' && role !== 'admin') {
      throw AppError.forbidden('FORBIDDEN_ROLE', `Role '${role}' cannot accept orders`);
    }
  } else if (to === 'READY') {
    if (role !== 'restaurant' && role !== 'admin') {
      throw AppError.forbidden('FORBIDDEN_ROLE', `Role '${role}' cannot mark orders READY`);
    }
  } else if (to === 'PICKED_UP') {
    if (role !== 'rider' && role !== 'restaurant' && role !== 'admin') {
      throw AppError.forbidden('FORBIDDEN_ROLE', `Role '${role}' cannot mark orders PICKED_UP`);
    }
    if (!hasAssignedRider && role !== 'admin') {
      throw AppError.conflict(
        'NO_RIDER_ASSIGNED',
        'Order cannot be marked PICKED_UP before a rider is assigned'
      );
    }
  } else if (to === 'DELIVERED') {
    if (role !== 'rider' && role !== 'admin') {
      throw AppError.forbidden('FORBIDDEN_ROLE', `Role '${role}' cannot mark orders DELIVERED`);
    }
  } else if (to === 'CANCELLED') {
    if (from === 'READY' && role === 'rider') {
      throw AppError.forbidden('FORBIDDEN_ROLE', 'Riders cannot cancel orders');
    }
    if (role === 'rider') {
      throw AppError.forbidden('FORBIDDEN_ROLE', 'Riders cannot cancel orders');
    }
  }

  return { allowed: true };
}
