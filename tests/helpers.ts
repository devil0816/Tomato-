import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { createTomatoApp, type TomatoApp } from '../src/app';
import type { AppConfig } from '../src/config';

export interface TestServer {
  tomato: TomatoApp;
  server: Server;
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startTestServer(overrides: Partial<AppConfig> = {}): Promise<TestServer> {
  const tomato = createTomatoApp({
    nodeEnv: 'test',
    dbPath: ':memory:',
    enableEvalHooks: true,
    paymentWebhookSecret: 'whsec_aiopen_r2_test',
    paymentWebhookToleranceSec: 300,
    rateLimitEnabled: false,
    offerSweepIntervalMs: 50,
    dispatchRetryIntervalMs: 150,
    riderSweepIntervalMs: 200,
    ...overrides,
  });
  tomato.startWorkers();

  const server = await new Promise<Server>((resolve) => {
    const s = tomato.app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port for test server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    tomato,
    server,
    baseUrl,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tomato.shutdown();
    },
  };
}

export function signWebhook(
  secret: string,
  rawBody: string,
  timestampSec = Math.floor(Date.now() / 1000)
): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

export async function httpJson(
  url: string,
  options: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
  } = {}
): Promise<{ status: number; headers: Headers; json: any; text: string }> {
  const headers: Record<string, string> = {
    ...(options.headers || {}),
  };
  if (options.token) {
    headers['Authorization'] = `Bearer ${options.token}`;
  }
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(url, {
    method: options.method || (body !== undefined ? 'POST' : 'GET'),
    headers,
    body,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 3000,
  intervalMs = 30
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}
