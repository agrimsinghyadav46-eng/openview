import { EventEmitter } from 'node:events';
import { Redis, type RedisOptions } from 'ioredis';

export type CacheBusMode = 'redis' | 'memory';

export interface CacheBusHealth {
  ok: boolean;
  mode: CacheBusMode;
  latencyMs: number;
  error?: string;
}

export interface IncrWithTtlResult {
  count: number;
  ttlRemainingSeconds: number;
}

export type BusMessageHandler = (message: string, channel: string) => void;
export type BusUnsubscribe = () => Promise<void>;

export interface CacheBus {
  readonly mode: CacheBusMode;
  get(key: string): Promise<string | null>;
  getJson<T>(key: string): Promise<T | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  setJson<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<number>;
  incrWithTtl(key: string, ttlSeconds: number): Promise<IncrWithTtlResult>;
  publish(channel: string, message: string): Promise<number>;
  publishJson<T>(channel: string, payload: T): Promise<number>;
  subscribe(channel: string, handler: BusMessageHandler): Promise<BusUnsubscribe>;
  healthCheck(): Promise<CacheBusHealth>;
  close(): Promise<void>;
}

export interface CreateCacheBusOptions {
  /** Redis connection URL (overrides process.env.REDIS_URL). */
  redisUrl?: string;
  /** Force 'memory' or 'redis' mode, or 'auto' (default: redis if URL set, else memory). */
  mode?: 'auto' | CacheBusMode;
  /** Optional key namespace prefix (e.g. 'tvultra:'). */
  keyPrefix?: string;
  /** Optional extra ioredis client options. */
  redisOptions?: RedisOptions;
  /** Background expired-entry cleanup interval in ms for memory adapter (default: 30_000). */
  sweepIntervalMs?: number;
}

interface MemoryEntry {
  value: string;
  expiresAt: number | null;
}

const INCR_WITH_TTL_LUA = `
local current = redis.call('INCR', KEYS[1])
local ttl = redis.call('TTL', KEYS[1])
if current == 1 or ttl < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
  ttl = tonumber(ARGV[1])
end
return { current, ttl }
`;

function validateTtlSeconds(ttlSeconds: number): number {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('ttlSeconds must be a finite positive number.');
  }
  return ttlSeconds;
}

/**
 * In-process TTL cache + EventEmitter pub/sub adapter with identical semantics to RedisCacheBus.
 * Used seamlessly when REDIS_URL is unset (local dev, single-instance deploy, and unit tests).
 */
export class MemoryCacheBus implements CacheBus {
  readonly mode: CacheBusMode = 'memory';

  private readonly store = new Map<string, MemoryEntry>();
  private readonly emitter = new EventEmitter();
  private readonly channels = new Map<string, Set<BusMessageHandler>>();
  private readonly keyPrefix: string;
  private sweepTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options?: { keyPrefix?: string; sweepIntervalMs?: number }) {
    this.keyPrefix = options?.keyPrefix ?? '';
    this.emitter.setMaxListeners(0);

    const intervalMs = options?.sweepIntervalMs ?? 30_000;
    if (intervalMs > 0) {
      this.sweepTimer = setInterval(() => this.sweepExpired(), intervalMs);
      this.sweepTimer.unref();
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('MemoryCacheBus is closed.');
    }
  }

  private prefixKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  private getValidEntry(fullKey: string): MemoryEntry | null {
    const entry = this.store.get(fullKey);
    if (!entry) return null;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.store.delete(fullKey);
      return null;
    }
    return entry;
  }

  private sweepExpired(): void {
    const now = Date.now();
    for (const [k, entry] of this.store.entries()) {
      if (entry.expiresAt !== null && now >= entry.expiresAt) {
        this.store.delete(k);
      }
    }
  }

  async get(key: string): Promise<string | null> {
    this.assertOpen();
    const entry = this.getValidEntry(this.prefixKey(key));
    return entry ? entry.value : null;
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.get(key);
    if (raw === null) return null;
    return JSON.parse(raw) as T;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    this.assertOpen();
    let expiresAt: number | null = null;
    if (ttlSeconds !== undefined) {
      const validTtl = validateTtlSeconds(ttlSeconds);
      expiresAt = Date.now() + validTtl * 1000;
    }
    this.store.set(this.prefixKey(key), { value, expiresAt });
  }

  async setJson<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    await this.set(key, JSON.stringify(value), ttlSeconds);
  }

  async del(key: string): Promise<number> {
    this.assertOpen();
    const fullKey = this.prefixKey(key);
    const existed = this.getValidEntry(fullKey) !== null;
    this.store.delete(fullKey);
    return existed ? 1 : 0;
  }

  async incrWithTtl(key: string, ttlSeconds: number): Promise<IncrWithTtlResult> {
    this.assertOpen();
    const validTtl = validateTtlSeconds(ttlSeconds);
    const fullKey = this.prefixKey(key);
    const now = Date.now();
    const existing = this.getValidEntry(fullKey);

    if (!existing) {
      const expiresAt = now + validTtl * 1000;
      this.store.set(fullKey, { value: '1', expiresAt });
      return {
        count: 1,
        ttlRemainingSeconds: Math.ceil(validTtl),
      };
    }

    if (!/^-?\d+$/.test(existing.value)) {
      throw new Error(`Value at key "${key}" is not an integer.`);
    }

    const nextCount = Number.parseInt(existing.value, 10) + 1;
    const expiresAt = existing.expiresAt ?? now + validTtl * 1000;
    this.store.set(fullKey, { value: String(nextCount), expiresAt });

    return {
      count: nextCount,
      ttlRemainingSeconds: Math.max(0, Math.ceil((expiresAt - now) / 1000)),
    };
  }

  async publish(channel: string, message: string): Promise<number> {
    this.assertOpen();
    const handlers = this.channels.get(channel);
    if (!handlers || handlers.size === 0) return 0;

    // Snapshot to allow unsubscribing inside a handler safely
    const snapshot = Array.from(handlers);
    this.emitter.emit(channel, message, channel);
    return snapshot.length;
  }

  async publishJson<T>(channel: string, payload: T): Promise<number> {
    return this.publish(channel, JSON.stringify(payload));
  }

  async subscribe(channel: string, handler: BusMessageHandler): Promise<BusUnsubscribe> {
    this.assertOpen();

    let handlers = this.channels.get(channel);
    if (!handlers) {
      handlers = new Set();
      this.channels.set(channel, handlers);
    }

    const safeListener = (msg: string, ch: string) => {
      try {
        handler(msg, ch);
      } catch {
        // Isolate subscriber exceptions so sibling subscribers still receive messages
      }
    };

    handlers.add(handler);
    this.emitter.on(channel, safeListener);

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) return;
      unsubscribed = true;
      this.emitter.off(channel, safeListener);
      const activeSet = this.channels.get(channel);
      if (activeSet) {
        activeSet.delete(handler);
        if (activeSet.size === 0) {
          this.channels.delete(channel);
        }
      }
    };
  }

  async healthCheck(): Promise<CacheBusHealth> {
    if (this.closed) {
      return {
        ok: false,
        mode: 'memory',
        latencyMs: 0,
        error: 'MemoryCacheBus is closed.',
      };
    }
    return {
      ok: true,
      mode: 'memory',
      latencyMs: 0,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.store.clear();
    this.channels.clear();
    this.emitter.removeAllListeners();
  }
}

/**
 * Production Redis adapter backed by ioredis with dedicated command and subscriber connections.
 */
export class RedisCacheBus implements CacheBus {
  readonly mode: CacheBusMode = 'redis';

  private readonly cmdClient: Redis;
  private subClient: Redis | null = null;
  private readonly redisUrl: string;
  private readonly redisOptions: RedisOptions;
  private readonly keyPrefix: string;
  private readonly channels = new Map<string, Set<BusMessageHandler>>();
  private closed = false;

  constructor(redisUrl: string, options?: { keyPrefix?: string; redisOptions?: RedisOptions }) {
    this.redisUrl = redisUrl;
    this.keyPrefix = options?.keyPrefix ?? '';
    this.redisOptions = {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: true,
      ...options?.redisOptions,
    };

    this.cmdClient = new Redis(this.redisUrl, this.redisOptions);
    this.cmdClient.on('error', () => {
      // Prevent unhandled error event crashes; callers see command/healthCheck rejections
    });
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('RedisCacheBus is closed.');
    }
  }

  private prefixKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  private getOrCreateSubClient(): Redis {
    if (!this.subClient) {
      this.subClient = new Redis(this.redisUrl, {
        ...this.redisOptions,
        enableReadyCheck: false,
      });
      this.subClient.on('error', () => {
        // Prevent unhandled error events
      });
      this.subClient.on('message', (channel: string, message: string) => {
        const handlers = this.channels.get(channel);
        if (!handlers) return;
        for (const handler of Array.from(handlers)) {
          try {
            handler(message, channel);
          } catch {
            // Isolate subscriber errors
          }
        }
      });
    }
    return this.subClient;
  }

  async get(key: string): Promise<string | null> {
    this.assertOpen();
    return this.cmdClient.get(this.prefixKey(key));
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.get(key);
    if (raw === null) return null;
    return JSON.parse(raw) as T;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    this.assertOpen();
    const fullKey = this.prefixKey(key);
    if (ttlSeconds !== undefined) {
      const validTtl = validateTtlSeconds(ttlSeconds);
      const ttlMs = Math.max(1, Math.round(validTtl * 1000));
      await this.cmdClient.set(fullKey, value, 'PX', ttlMs);
    } else {
      await this.cmdClient.set(fullKey, value);
    }
  }

  async setJson<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    await this.set(key, JSON.stringify(value), ttlSeconds);
  }

  async del(key: string): Promise<number> {
    this.assertOpen();
    return this.cmdClient.del(this.prefixKey(key));
  }

  async incrWithTtl(key: string, ttlSeconds: number): Promise<IncrWithTtlResult> {
    this.assertOpen();
    const validTtl = Math.max(1, Math.ceil(validateTtlSeconds(ttlSeconds)));
    const result = (await this.cmdClient.eval(
      INCR_WITH_TTL_LUA,
      1,
      this.prefixKey(key),
      String(validTtl),
    )) as [number, number];

    return {
      count: Number(result[0]),
      ttlRemainingSeconds: Math.max(0, Number(result[1])),
    };
  }

  async publish(channel: string, message: string): Promise<number> {
    this.assertOpen();
    return this.cmdClient.publish(channel, message);
  }

  async publishJson<T>(channel: string, payload: T): Promise<number> {
    return this.publish(channel, JSON.stringify(payload));
  }

  async subscribe(channel: string, handler: BusMessageHandler): Promise<BusUnsubscribe> {
    this.assertOpen();
    const sub = this.getOrCreateSubClient();

    let handlers = this.channels.get(channel);
    const isFirstForChannel = !handlers || handlers.size === 0;
    if (!handlers) {
      handlers = new Set();
      this.channels.set(channel, handlers);
    }
    handlers.add(handler);

    if (isFirstForChannel) {
      await sub.subscribe(channel);
    }

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) return;
      unsubscribed = true;
      const activeSet = this.channels.get(channel);
      if (!activeSet) return;
      activeSet.delete(handler);
      if (activeSet.size === 0) {
        this.channels.delete(channel);
        if (this.subClient && !this.closed) {
          await this.subClient.unsubscribe(channel);
        }
      }
    };
  }

  async healthCheck(): Promise<CacheBusHealth> {
    const started = performance.now();
    if (this.closed) {
      return {
        ok: false,
        mode: 'redis',
        latencyMs: 0,
        error: 'RedisCacheBus is closed.',
      };
    }
    try {
      const reply = await this.cmdClient.ping();
      return {
        ok: reply === 'PONG',
        mode: 'redis',
        latencyMs: Math.round((performance.now() - started) * 100) / 100,
      };
    } catch (err) {
      return {
        ok: false,
        mode: 'redis',
        latencyMs: Math.round((performance.now() - started) * 100) / 100,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.channels.clear();

    const safeShutdown = async (client: Redis | null) => {
      if (!client) return;
      try {
        if (client.status === 'ready' || client.status === 'connect') {
          await client.quit();
        } else {
          client.disconnect();
        }
      } catch {
        client.disconnect();
      }
    };

    await Promise.all([safeShutdown(this.subClient), safeShutdown(this.cmdClient)]);
    this.subClient = null;
  }
}

let singletonBus: CacheBus | null = null;

/**
 * Creates a CacheBus instance backed by Redis (ioredis) when REDIS_URL is provided,
 * or an interface-compatible in-process TTL/EventEmitter adapter otherwise.
 */
export function createCacheBus(options?: CreateCacheBusOptions): CacheBus {
  const mode = options?.mode ?? 'auto';
  const redisUrl = options?.redisUrl?.trim() || process.env.REDIS_URL?.trim() || '';

  if (mode === 'memory' || (mode === 'auto' && !redisUrl)) {
    return new MemoryCacheBus({
      keyPrefix: options?.keyPrefix,
      sweepIntervalMs: options?.sweepIntervalMs,
    });
  }

  if (!redisUrl) {
    throw new Error('REDIS_URL is required when CacheBus mode is explicitly set to "redis".');
  }

  return new RedisCacheBus(redisUrl, {
    keyPrefix: options?.keyPrefix,
    redisOptions: options?.redisOptions,
  });
}

/** Returns (and lazily initializes) the process-wide CacheBus singleton. */
export function getCacheBus(): CacheBus {
  if (!singletonBus) {
    singletonBus = createCacheBus();
  }
  return singletonBus;
}

/** Replaces the default singleton CacheBus (useful for isolated tests). */
export function setDefaultCacheBus(bus: CacheBus | null): void {
  singletonBus = bus;
}

/** Closes the provided CacheBus or closes and resets the process-wide singleton. */
export async function closeCacheBus(bus?: CacheBus): Promise<void> {
  if (bus) {
    await bus.close();
    if (singletonBus === bus) {
      singletonBus = null;
    }
    return;
  }

  if (singletonBus) {
    const active = singletonBus;
    singletonBus = null;
    await active.close();
  }
}
