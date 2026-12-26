export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export class Logger {
  private readonly silent: boolean;

  constructor(silent = false) {
    this.silent = silent;
  }

  private emit(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (this.silent && level !== 'error') return;
    const entry = {
      level,
      timestamp: new Date().toISOString(),
      message,
      ...(meta || {}),
    };
    const line = JSON.stringify(entry);
    if (level === 'error') {
      console.error(line);
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.emit('debug', message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.emit('info', message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.emit('warn', message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.emit('error', message, meta);
  }
}
