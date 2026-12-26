import { Router } from 'express';
import type { AuthedRequest } from '../lib/auth';
import { AppError } from '../lib/errors';
import type { PaymentService, WebhookPayload } from '../services/paymentService';

/**
 * Payment webhook route:
 * POST /api/payments/webhook
 * Header: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 */
export function createPaymentRoutes(paymentService: PaymentService): Router {
  const router = Router();

  router.post('/api/payments/webhook', (req: AuthedRequest, res, next) => {
    try {
      const signatureHeader = req.headers['x-signature'] as string | undefined;
      const rawBody = req.rawBody;
      if (!rawBody) {
        throw AppError.badRequest(
          'MISSING_RAW_BODY',
          'Webhook raw request body could not be read for signature verification'
        );
      }

      let payload: WebhookPayload;
      try {
        payload =
          req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0
            ? (req.body as WebhookPayload)
            : (JSON.parse(rawBody.toString('utf8')) as WebhookPayload);
      } catch {
        throw AppError.badRequest('INVALID_JSON', 'Invalid JSON body in payment webhook');
      }

      const result = paymentService.verifyAndProcessWebhook(rawBody, signatureHeader, payload);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
