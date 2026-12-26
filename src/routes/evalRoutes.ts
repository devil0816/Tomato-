import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config';
import type { AppDatabase } from '../db/database';
import { hashPassword, signToken } from '../lib/auth';
import { AppError } from '../lib/errors';
import { validateBody } from '../lib/validation';
import type { LocationStore } from '../stores/locationStore';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 28.6139, lng: 77.209 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

/**
 * Test hook endpoint required for automated evaluation:
 * POST /api/eval/actors
 * Gated strictly by ENABLE_EVAL_HOOKS env flag.
 */
export function createEvalRoutes(
  db: AppDatabase,
  locationStore: LocationStore,
  config: AppConfig
): Router {
  const router = Router();

  router.post('/api/eval/actors', validateBody(evalActorsSchema), (req, res, next) => {
    try {
      if (!config.enableEvalHooks) {
        throw AppError.notFound('NOT_FOUND', 'Eval hooks are disabled on this deployment');
      }

      const { riders, restaurants, customers, near, rider_capacity } = req.body as z.infer<
        typeof evalActorsSchema
      >;
      const now = Date.now();
      const batchId = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
      // Pre-hash one password for fast bulk actor provisioning (avoids 200x scrypt lag)
      const sharedHash = hashPassword('eval_actor_pw');

      const createdRiders: Array<{ id: string; token: string; capacity: number }> = [];
      const createdRestaurants: Array<{ id: string; token: string }> = [];
      const createdCustomers: Array<{ id: string; token: string }> = [];
      const riderSeeds: Array<{ id: string; lat: number; lng: number }> = [];

      db.transaction(() => {
        const insertUser = db.db.prepare(
          `INSERT INTO users (id, email, password_hash, role, name, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        );
        const insertRider = db.db.prepare(
          `INSERT INTO riders (id, user_id, name, capacity, active_orders, status, lat, lng, last_seen_at, updated_at)
           VALUES (?, ?, ?, ?, 0, 'ONLINE', ?, ?, ?, ?)`
        );
        const insertRestaurant = db.db.prepare(
          `INSERT INTO restaurants (id, owner_id, name, lat, lng, prep_time_min, created_at)
           VALUES (?, ?, ?, ?, ?, 10, ?)`
        );

        for (let i = 0; i < riders; i++) {
          const rid = `rid_${batchId}_${i}`;
          const uid = `usr_${rid}`;
          const email = `${rid}@eval.tomato.local`;
          const name = `Eval Rider ${i + 1}`;
          // Position evenly on a ~500m ring around `near` so unpinged riders are
          // immediately online inside dispatch radius, while explicit pings closer to `near` win.
          const angle = (2 * Math.PI * i) / Math.max(1, riders);
          const lat = near.lat + Math.sin(angle) * 0.0045;
          const lng = near.lng + Math.cos(angle) * 0.0045;

          insertUser.run(uid, email, sharedHash, 'rider', name, now);
          insertRider.run(rid, uid, name, rider_capacity, lat, lng, now, now);
          riderSeeds.push({ id: rid, lat, lng });

          const token = signToken(
            { id: uid, email, role: 'rider', name },
            config.jwtSecret,
            config.jwtExpiresIn
          );
          createdRiders.push({ id: rid, token, capacity: rider_capacity });
        }

        for (let i = 0; i < restaurants; i++) {
          const restId = `rest_${batchId}_${i}`;
          const uid = `usr_${restId}`;
          const email = `${restId}@eval.tomato.local`;
          const name = `Eval Restaurant ${i + 1}`;

          insertUser.run(uid, email, sharedHash, 'restaurant', name, now);
          insertRestaurant.run(restId, uid, name, near.lat, near.lng, now);

          const token = signToken(
            { id: uid, email, role: 'restaurant', name },
            config.jwtSecret,
            config.jwtExpiresIn
          );
          createdRestaurants.push({ id: restId, token });
        }

        for (let i = 0; i < customers; i++) {
          const cid = `cust_${batchId}_${i}`;
          const email = `${cid}@eval.tomato.local`;
          const name = `Eval Customer ${i + 1}`;

          insertUser.run(cid, email, sharedHash, 'customer', name, now);

          const token = signToken(
            { id: cid, email, role: 'customer', name },
            config.jwtSecret,
            config.jwtExpiresIn
          );
          createdCustomers.push({ id: cid, token });
        }
      });

      // Index seeded riders into spatial location store immediately
      for (const seed of riderSeeds) {
        locationStore.recordPing(seed.id, seed.lat, seed.lng, { timestampMs: now });
      }

      res.status(201).json({
        riders: createdRiders,
        restaurants: createdRestaurants,
        customers: createdCustomers,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
