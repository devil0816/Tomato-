import { createTomatoApp } from './app';

const tomato = createTomatoApp();
tomato.startWorkers();

const server = tomato.app.listen(tomato.config.port, () => {
  tomato.logger.info('Tomato Dispatch backend listening', {
    port: tomato.config.port,
    docs: `http://localhost:${tomato.config.port}/docs`,
    eval_hooks_enabled: tomato.config.enableEvalHooks,
    batching_enabled: tomato.config.batchingEnabled,
    redis_mirror: Boolean(tomato.config.redisUrl),
  });
});

function handleShutdown(signal: string): void {
  tomato.logger.info(`Received ${signal}, shutting down gracefully...`);
  server.close(() => {
    tomato.shutdown();
    process.exit(0);
  });
  setTimeout(() => {
    tomato.shutdown();
    process.exit(1);
  }, 5000).unref();
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
