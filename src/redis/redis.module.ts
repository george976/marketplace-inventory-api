import { Global, Inject, Injectable, Logger, Module, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import Redis from 'ioredis';
import { SETTINGS, Settings } from '../config/config.module';

@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  private readonly client: Redis;
  private readonly logger = new Logger(RedisService.name);
  private connected = false;
  constructor(@Inject(SETTINGS) settings: Settings) {
    this.client = new Redis(settings.redisUrl, {
      lazyConnect: true,
      enableOfflineQueue: false,
      connectTimeout: 2000,
      commandTimeout: 1200,
      maxRetriesPerRequest: 0,
      // Never replay a command whose result is unknown after a disconnect.
      autoResendUnfulfilledCommands: false,
      retryStrategy: attempt => Math.min(250 * attempt, 3000),
    });
    // Do not log connection strings, credentials, command arguments or error messages.
    this.client.on('error', () => {
      if (this.connected) {
        this.connected = false;
        this.logger.warn({ event: 'redis_unavailable' });
      }
    });
    this.client.on('ready', () => {
      this.connected = true;
      this.logger.log({ event: 'redis_ready' });
    });
    this.client.on('close', () => { this.connected = false; });
  }
  async onModuleInit() {
    try { await this.client.connect(); }
    catch { this.logger.warn({ event: 'redis_initial_connection_failed' }); }
    // On failure ioredis reconnects; the limiter fails closed until it is ready.
  }
  onApplicationShutdown() { this.client.disconnect(false); }
  async ping(): Promise<boolean> {
    if (this.client.status !== 'ready') return false;
    try { return (await this.client.ping()) === 'PONG'; }
    catch { return false; }
  }
  async eval(script: string, keys: string[], args: number[]): Promise<unknown> {
    if (this.client.status !== 'ready') throw new Error('Redis not ready');
    return this.client.eval(script, keys.length, ...keys, ...args.map(String));
  }
}
@Global()
@Module({ providers: [RedisService], exports: [RedisService] })
export class RedisModule {}
