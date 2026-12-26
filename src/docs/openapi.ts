export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Tomato Dispatch & Real-Time Delivery API',
    version: '1.0.0',
    description:
      'Production-grade backend for Tomato (50,000 orders/day in one city). Features strict JWT RBAC, idempotent order creation, order state machine with payment gating, high-frequency spatial rider location ingestion with 60s offline detection, async queue-driven dispatch with atomic double-assignment & capacity guarantees, live SSE tracking with dynamic ETA, HMAC-SHA256 payment webhooks with replay protection, grounded tool-calling AI support, route batching, surge-aware scoring, and rate limiting.',
  },
  servers: [{ url: '/', description: 'Current server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorEnvelope: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message', 'request_id'],
            properties: {
              code: { type: 'string', example: 'INVALID_TRANSITION' },
              message: { type: 'string' },
              details: { type: 'object' },
              request_id: { type: 'string' },
            },
          },
        },
      },
      Coords: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90, example: 28.6139 },
          lng: { type: 'number', minimum: -180, maximum: 180, example: 77.209 },
          address: { type: 'string' },
        },
      },
      OrderItem: {
        type: 'object',
        required: ['name', 'quantity', 'price'],
        properties: {
          name: { type: 'string', example: 'Margherita Pizza' },
          quantity: { type: 'integer', minimum: 1, example: 2 },
          price: { type: 'number', minimum: 0, example: 12.5 },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string', example: 'ord_abc123def456' },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          rider_id: { type: ['string', 'null'] },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: {
            type: 'string',
            enum: ['PENDING', 'SUCCEEDED', 'FAILED'],
          },
          subtotal: { type: 'number' },
          surge_multiplier: { type: 'number' },
          delivery_fee: { type: 'number' },
          total: { type: 'number', example: 28.5 },
          pickup: { $ref: '#/components/schemas/Coords' },
          dropoff: { $ref: '#/components/schemas/Coords' },
          eta: {
            type: ['object', 'null'],
            properties: {
              eta_seconds: { type: 'integer' },
              eta_minutes: { type: 'integer' },
              distance_remaining_km: { type: 'number' },
              phase: {
                type: 'string',
                enum: ['PREPARING', 'AWAITING_RIDER', 'TO_PICKUP', 'TO_DROPOFF', 'DELIVERED', 'CANCELLED'],
              },
              estimated_arrival_at: { type: ['string', 'null'], format: 'date-time' },
            },
          },
          batch_group_id: { type: ['string', 'null'] },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Liveness probe',
        responses: { '200': { description: 'Service is running' } },
      },
    },
    '/ready': {
      get: {
        tags: ['Health'],
        summary: 'Readiness probe with DB, online riders, and queue depth',
        responses: { '200': { description: 'Service is ready' } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant, rider, or admin account',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 6 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'User registered with JWT token' } },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate and receive a JWT token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Authenticated' }, '401': { description: 'Invalid credentials' } },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Get authenticated user profile',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Current user profile' } },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval Hooks'],
        summary: 'Provision test riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', default: 0 },
                  restaurants: { type: 'integer', default: 0 },
                  customers: { type: 'integer', default: 0 },
                  near: { $ref: '#/components/schemas/Coords' },
                  rider_capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Created test actors with JWT tokens',
          },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create a new order (idempotent via Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 'Unique client key ensuring safe retries without duplicate orders',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'items'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
                  dropoff: { $ref: '#/components/schemas/Coords' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Order created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '400': { description: 'Validation error or missing Idempotency-Key' },
          '409': { description: 'Idempotency key reused with different payload' },
        },
      },
      get: {
        tags: ['Orders'],
        summary: 'List orders visible to the authenticated role',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'List of orders' } },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details, live ETA, and event history',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Order details', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order state (strict state machine, payment gate on ACCEPTED, async dispatch enqueue on READY)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Updated order' },
          '409': { description: 'Illegal state transition or payment required' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Realtime Tracking'],
        summary: 'Subscribe to live SSE stream of order status, rider location, and ETA updates',
        description:
          'Authenticate via Authorization: Bearer <jwt> or ?token=<jwt> query param (for browser EventSource). Emits events: snapshot, order.status, order.assigned, dispatch.offer_created, dispatch.offer_expired, rider.location, eta.update.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'token', in: 'query', required: false, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'text/event-stream SSE feed' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders & Dispatch'],
        summary: 'Ingest rider GPS ping (every ~5s). Riders silent >60s go offline.',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  heading: { type: 'number' },
                  speed_kmh: { type: 'number' },
                  timestamp: { type: 'number', description: 'Optional unix ms or seconds timestamp' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Location ingested' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders & Dispatch'],
        summary: 'List active pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Active offers',
            content: {
              'application/json': {
                example: {
                  offers: [{ offer_id: 'ofr_123', order_id: 'ord_456', distance_km: 0.42, is_batched: false }],
                },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders & Dispatch'],
        summary: 'Atomically accept a dispatch offer (rejects expired offers, double assignment, and over-capacity)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned' },
          '409': { description: 'OFFER_EXPIRED, ORDER_ALREADY_ASSIGNED, or RIDER_AT_CAPACITY' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders & Dispatch'],
        summary: 'Reject a dispatch offer and trigger immediate re-dispatch to next rider',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Offer rejected' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Signed payment webhook with HMAC-SHA256 verification, replay window check, and idempotency',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', example: 'evt_pay_001' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id'],
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Webhook accepted (idempotent on duplicate event id)' },
          '401': { description: 'Invalid signature or expired timestamp' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['AI Support & Ops'],
        summary: 'Grounded AI support assistant answering order status and delay questions via real tool calls',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question'],
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Grounded response with tool_calls trace and delay_reasons' } },
      },
    },
    '/api/ops/delays': {
      get: {
        tags: ['AI Support & Ops'],
        summary: 'Aggregated delay reason classifications for ops',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Delay counts and recent classifications' } },
      },
    },
    '/api/ops/metrics': {
      get: {
        tags: ['AI Support & Ops'],
        summary: 'Live operational metrics, surge multiplier, dispatch latency, and safety invariants',
        responses: { '200': { description: 'Live metrics snapshot' } },
      },
    },
  },
};
