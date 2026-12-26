import type { NextFunction, Request, Response } from 'express';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }

  static badRequest(code: string, message: string, details?: unknown): AppError {
    return new AppError(400, code, message, details);
  }

  static unauthorized(code: string, message: string, details?: unknown): AppError {
    return new AppError(401, code, message, details);
  }

  static forbidden(code: string, message: string, details?: unknown): AppError {
    return new AppError(403, code, message, details);
  }

  static notFound(code: string, message: string, details?: unknown): AppError {
    return new AppError(404, code, message, details);
  }

  static conflict(code: string, message: string, details?: unknown): AppError {
    return new AppError(409, code, message, details);
  }

  static tooManyRequests(code: string, message: string, details?: unknown): AppError {
    return new AppError(429, code, message, details);
  }
}

export function formatErrorResponse(
  code: string,
  message: string,
  requestId: string,
  details?: unknown
) {
  return {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      request_id: requestId,
    },
  };
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const requestId = (req as Request & { requestId?: string }).requestId || 'unknown';

  if (err instanceof AppError) {
    res
      .status(err.statusCode)
      .json(formatErrorResponse(err.code, err.message, requestId, err.details));
    return;
  }

  // Handle malformed JSON from express.json()
  if (
    err &&
    typeof err === 'object' &&
    'type' in err &&
    (err as { type?: string }).type === 'entity.parse.failed'
  ) {
    res
      .status(400)
      .json(formatErrorResponse('INVALID_JSON', 'Malformed JSON request body', requestId));
    return;
  }

  // Handle SQLite constraint errors gracefully if they ever surface directly
  if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
    res
      .status(409)
      .json(formatErrorResponse('CONFLICT', 'Resource state conflict', requestId));
    return;
  }

  if (process.env.NODE_ENV !== 'test') {
    console.error(
      JSON.stringify({
        level: 'error',
        request_id: requestId,
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
        timestamp: new Date().toISOString(),
      })
    );
  }

  res
    .status(500)
    .json(formatErrorResponse('INTERNAL_ERROR', 'An unexpected error occurred', requestId));
}
