import type { ResponseStore } from '@edgewarn/web-utils/net';
import { CACHE_RETENTION_MS, TtlMap } from './internal/ttl-map.ts';
import { MODEL_CACHE_WRITE_QUEUE } from './limits.ts';

export interface ModelMessageCacheOptions {
    /** Injected persistent store. Omit or pass null to keep messages in memory only. */
    store?: ResponseStore | null;
    /** Compressed bytes kept in memory between jobs. */
    memoryBytes: number;
    /** How long a message is kept in memory after it was first stored (default `CACHE_RETENTION_MS`). */
    maxAgeMs?: number;
    /** Disk writes waiting behind the one in flight before the least urgent is dropped (default `MODEL_CACHE_WRITE_QUEUE`). */
    writeQueue?: number;
    now?: () => number;
}

interface PendingWrite {
    key: string;
    bytes: Uint8Array;
    signal?: AbortSignal;
    priority: number;
}

const entryUrl = (key: string) => `https://model-msg.invalid/${encodeURIComponent(key)}`;

/**
 * Compressed messages in a bounded memory LRU and an injected persistent store. Disk eviction and expiry belong
 * to the store, so only the counters this class can see are kept here.
 */
export class ModelMessageCache {
    private readonly store: ResponseStore | null;
    private readonly memory: TtlMap<string, Uint8Array>;
    private memoryUsed = 0;
    private memoryBytes: number;
    private maxAgeMs: number;
    private readonly writeQueue: number;
    private readonly now: () => number;
    private pending: PendingWrite[] = [];
    private draining: Promise<void> | null = null;
    stats = { memoryHits: 0, diskHits: 0, misses: 0, puts: 0, putFailures: 0, droppedWrites: 0 };

    constructor(opts: ModelMessageCacheOptions) {
        this.store = opts.store ?? null;
        this.memoryBytes = opts.memoryBytes;
        this.maxAgeMs = opts.maxAgeMs ?? CACHE_RETENTION_MS;
        this.writeQueue = opts.writeQueue ?? MODEL_CACHE_WRITE_QUEUE;
        this.now = opts.now ?? (() => Date.now());
        this.memory = new TtlMap({
            now: this.now,
            ttlMs: this.maxAgeMs,
            onExpire: (bytes) => {
                this.memoryUsed -= bytes.byteLength;
            },
        });
    }
    get disabled(): boolean {
        return !this.store || this.store.disabled;
    }
    get diskBytes(): number {
        return this.store?.totalBytes ?? 0;
    }
    configure(memoryBytes: number, maxBytes: number, maxAgeMs: number): void {
        this.memoryBytes = memoryBytes;
        this.maxAgeMs = maxAgeMs;
        this.store?.configure(maxBytes, maxAgeMs);
        this.trimMemory();
    }
    async get(key: string): Promise<Uint8Array | null> {
        const mem = this.memory.get(key);
        if (mem) {
            this.memory.touch(key);
            this.stats.memoryHits++;
            return mem;
        }
        const response = this.store ? await this.store.get(entryUrl(key)) : null;
        if (!response) {
            this.stats.misses++;
            return null;
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        const storedAt = response.headers.get('x-edgewarn-cache-stored-at');
        this.remember(key, bytes, storedAt === null ? this.now() : Number(storedAt));
        this.stats.diskHits++;
        return bytes;
    }
    /**
     * Fills the memory cache now and writes to the store behind the caller, one write at a time, so the store never
     * sits on a frame's path. A write whose `signal` has aborted is skipped. Past `writeQueue` waiting writes the
     * least urgent is dropped (`priority`: lower is more urgent; the oldest among equals), so the bytes of the frame
     * in view outlive look-ahead's.
     */
    put(key: string, bytes: Uint8Array, signal?: AbortSignal, priority = 0): void {
        this.remember(key, bytes);
        if (this.disabled) return;
        this.pending.push({ key, bytes, signal, priority });
        while (this.pending.length > this.writeQueue) {
            let drop = 0;
            this.pending.forEach((write, i) => {
                if (write.priority > this.pending[drop].priority) drop = i;
            });
            this.pending.splice(drop, 1);
            this.stats.droppedWrites++;
        }
        this.draining ??= this.drain();
    }
    /** Resolves when every queued store write has finished. */
    async flush(): Promise<void> {
        while (this.draining) await this.draining;
    }
    private async drain(): Promise<void> {
        try {
            for (let job = this.pending.shift(); job; job = this.pending.shift()) {
                if (job.signal?.aborted) continue;
                // A failed write only costs a later re-download.
                const stored = await this.store!.put(
                    entryUrl(job.key),
                    new Response(job.bytes.slice() as Uint8Array<ArrayBuffer>),
                    job.bytes.byteLength,
                ).catch(() => false);
                if (stored) this.stats.puts++;
                else this.stats.putFailures++;
            }
        } finally {
            this.draining = null;
        }
    }
    private remember(key: string, bytes: Uint8Array, storedAt = this.now()): void {
        if (bytes.byteLength > this.memoryBytes) return;
        const old = this.memory.get(key);
        if (old) this.memoryUsed -= old.byteLength;
        this.memory.set(key, bytes, Math.max(0, this.maxAgeMs - (this.now() - storedAt)));
        this.memoryUsed += bytes.byteLength;
        this.trimMemory();
    }
    private trimMemory(): void {
        for (const [key, bytes] of this.memory) {
            if (this.memoryUsed <= this.memoryBytes) break;
            this.memory.delete(key);
            this.memoryUsed -= bytes.byteLength;
        }
    }
}
