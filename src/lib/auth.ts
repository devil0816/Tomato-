import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { AuthUser, UserRole } from '../types';
import { AppError } from './errors';

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const stored = Buffer.from(keyHex, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

export function signToken(user: AuthUser, secret: string, expiresIn: string): string {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      email: user.email,
      name: user.name,
    },
    secret,
    { expiresIn: expiresIn as jwt.SignOptions['expiresIn'] }
  );
}

export function verifyToken(token: string, secret: string): AuthUser {
  try {
    const payload = jwt.verify(token, secret) as jwt.JwtPayload;
    if (!payload.sub || !payload.role) {
      throw AppError.unauthorized('INVALID_TOKEN', 'Token payload is missing required claims');
    }
    return {
      id: String(payload.sub),
      role: String(payload.role) as UserRole,
      email: String(payload.email || ''),
      name: String(payload.name || ''),
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw AppError.unauthorized('INVALID_TOKEN', 'Invalid or expired authentication token');
  }
}

export interface AuthedRequest extends Request {
  user?: AuthUser;
  requestId?: string;
  rawBody?: Buffer;
}

export function extractBearerToken(req: Request, allowQueryToken = false): string | null {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    if (token) return token;
  }
  if (allowQueryToken && typeof req.query.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return null;
}

export function requireAuth(jwtSecret: string, allowQueryToken = false) {
  return (req: AuthedRequest, _res: Response, next: NextFunction): void => {
    const token = extractBearerToken(req, allowQueryToken);
    if (!token) {
      next(AppError.unauthorized('AUTH_REQUIRED', 'Missing Bearer authentication token'));
      return;
    }
    try {
      req.user = verifyToken(token, jwtSecret);
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireRoles(...roles: UserRole[]) {
  return (req: AuthedRequest, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(AppError.unauthorized('AUTH_REQUIRED', 'Authentication required'));
      return;
    }
    if (!roles.includes(req.user.role)) {
      next(
        AppError.forbidden(
          'FORBIDDEN_ROLE',
          `Role '${req.user.role}' is not permitted to perform this action`,
          { required_roles: roles }
        )
      );
      return;
    }
    next();
  };
}
