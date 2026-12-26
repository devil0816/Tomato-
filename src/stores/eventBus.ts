import { EventEmitter } from 'node:events';
import type { RealtimeEvent } from '../types';

export type OrderEventListener = (event: RealtimeEvent) => void;

/**
 * In-process pub/sub event bus fanning out realtime events to SSE subscribers.
 * Structured behind a narrow interface so Redis Pub/Sub can drop in for multi-instance scale.
 */
export class EventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  public publish(event: RealtimeEvent): void {
    if (event.order_id) {
      this.emitter.emit(`order:${event.order_id}`, event);
    }
    if (event.rider_id) {
      this.emitter.emit(`rider:${event.rider_id}`, event);
    }
    if (event.restaurant_id) {
      this.emitter.emit(`restaurant:${event.restaurant_id}`, event);
    }
    this.emitter.emit('all', event);
  }

  public subscribeOrder(orderId: string, listener: OrderEventListener): () => void {
    const channel = `order:${orderId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  public subscribeRider(riderId: string, listener: OrderEventListener): () => void {
    const channel = `rider:${riderId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  public subscribeAll(listener: OrderEventListener): () => void {
    this.emitter.on('all', listener);
    return () => {
      this.emitter.off('all', listener);
    };
  }
}
