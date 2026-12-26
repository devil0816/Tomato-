import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config';
import type { AppDatabase } from '../db/database';
import { type AuthedRequest, hashPassword, requireAuth, signToken, verifyPassword } from '../lib/auth';
import { AppError } from '../lib/errors';
import { validateBody } from '../lib/validation';
import type { UserRow } from '../types';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(100),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']).default('customer'),
  // Optional metadata for restaurant/rider roles
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  prep_time_min: z.number().int().min(1).max(120).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export function createAuthRoutes(db: AppDatabase, config: AppConfig): Router {
  const router = Router();

  router.post('/api/auth/register', validateBody(registerSchema), (req, res, next) => {
    try {
      const { email, password, name, role, lat, lng, prep_time_min, capacity } = req.body as z.infer<
        typeof registerSchema
      >;
      const normalizedEmail = email.toLowerCase();

      const existing = db.db
        .prepare('SELECT id FROM users WHERE email = ?')
        .get(normalizedEmail);
      if (existing) {
        throw AppError.conflict('EMAIL_EXISTS', 'An account with this email already exists');
      }

      const now = Date.now();
      const userId = `usr_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
      const passwordHash = hashPassword(password);

      let restaurantId: string | undefined;
      let riderId: string | undefined;

      db.transaction(() => {
        db.db
          .prepare(
            `INSERT INTO users (id, email, password_hash, role, name, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(userId, normalizedEmail, passwordHash, role, name, now);

        if (role === 'restaurant') {
          restaurantId = `rest_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
          db.db
            .prepare(
              `INSERT INTO restaurants (id, owner_id, name, lat, lng, prep_time_min, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              restaurantId,
              userId,
              name,
              lat ?? 28.6139,
              lng ?? 77.209,
              prep_time_min ?? 10,
              now
            );
        } else if (role === 'rider') {
          riderId = `rid_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
          db.db
            .prepare(
              `INSERT INTO riders (id, user_id, name, capacity, active_orders, status, updated_at)
               VALUES (?, ?, ?, ?, 0, 'OFFLINE', ?)`
            )
            .run(riderId, userId, name, capacity ?? 2, now);
        }
      });

      const user = { id: userId, email: normalizedEmail, role, name };
      const token = signToken(user, config.jwtSecret, config.jwtExpiresIn);

      res.status(201).json({
        user,
        token,
        ...(restaurantId ? { restaurant_id: restaurantId } : {}),
        ...(riderId ? { rider_id: riderId } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/auth/login', validateBody(loginSchema), (req, res, next) => {
    try {
      const { email, password } = req.body as z.infer<typeof loginSchema>;
      const row = db.db
        .prepare('SELECT * FROM users WHERE email = ?')
        .get(email.toLowerCase()) as UserRow | undefined;

      if (!row || !verifyPassword(password, row.password_hash)) {
        throw AppError.unauthorized('INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const user = { id: row.id, email: row.email, role: row.role, name: row.name };
      const token = signToken(user, config.jwtSecret, config.jwtExpiresIn);

      res.json({ user, token });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/auth/me', requireAuth(config.jwtSecret), (req: AuthedRequest, res) => {
    const user = req.user!;
    const restaurant =
      user.role === 'restaurant'
        ? db.db.prepare('SELECT id, name, lat, lng FROM restaurants WHERE owner_id = ?').get(user.id)
        : undefined;
    const rider =
      user.role === 'rider'
        ? db.db
            .prepare('SELECT id, name, capacity, active_orders, status FROM riders WHERE user_id = ?')
            .get(user.id)
        : undefined;

    res.json({
      user,
      ...(restaurant ? { restaurant } : {}),
      ...(rider ? { rider } : {}),
    });
  });

  return router;
}
