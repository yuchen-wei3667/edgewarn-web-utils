import { TtlMap } from '../internal/ttl-map.ts';
import { ModelCancelled, ModelHttpError } from './errors.ts';

/** One byte range of one object. `end` is inclusive; null reads to the end of the object. */
export interface ModelRange {
    url: string;
    start: number;
    end: number | null;
}

interface RangeConsumer {
    check: () => void;
    onProgress?: (done: number, total: number) => void;
    /** Aborts when the consumer's job was cancelled. A shared read ends only when every consumer's signal has aborted. */
    signal?: AbortSignal;
    /** The listener this consumer put on its signal; removed when the consumer leaves. */
    onAbort?: () => void;
    /** Lower is more urgent; a shared read asks for fetch slots at the lowest value among its consumers. */
    priority: number;
}
interface PendingRead {
    consumers: Set<RangeConsumer>;
    controller: AbortController;
    promise: Promise<{ bytes: Uint8Array[]; fetched: number }>;
    done: number;
    total: number;
    charged: boolean;
}

/** What the fetcher needs of a message cache: `ModelMessageCache` satisfies it, and so does a Map-backed fake. */
export interface ModelByteCache {
    get(key: string): Promise<Uint8Array | null>;
    /** May write behind the caller; `signal` and `priority` are hints a queued write can honour. */
    put(key: string, bytes: Uint8Array, signal?: AbortSignal, priority?: number): void | Promise<void>;
}

interface ModelFetcherOptions {
    cache: ModelByteCache;
    fetch?: typeof fetch;
    /** Small text objects (`.idx` inventories, manifests) kept as promises, newest last. */
    textEntries?: number;
    /** Characters of those text objects kept in memory; one ECMWF ensemble inventory is about 2 MB. */
    textBytes?: number;
    /** Requests in flight at once. */
    concurrency?: number;
}

/**
 * The network half every source adapter shares: a concurrency limit, the memory/Cache Storage message cache
 * and the merging of byte-adjacent ranges into one request. Adapters say which ranges they need; this reads
 * them. Runs in the worker (or in Node for tests and tools).
 */
export class ModelFetcher {
    opts: ModelFetcherOptions;
    stats = { bytesFetched: 0, requests: 0 };
    private active = 0;
    private waiters: Array<{ priority: number; seq: number; wake: () => void }> = [];
    private waiterSeq = 0;
    private texts = new TtlMap<string, Promise<string>>({
        onExpire: (_text, url) => this.forgetTextSize(url),
    });
    /** Length of each resolved text in `texts`, for the `textBytes` budget. */
    private textSizes = new Map<string, number>();
    private textUsed = 0;
    private reads = new Map<string, PendingRead>();

    constructor(options: ModelFetcherOptions) {
        this.opts = options;
    }

    private get fetchImpl(): typeof fetch {
        return this.opts.fetch ?? ((input, init) => fetch(input, init));
    }

    /**
     * Run `fn` in a fetch place. Waiters are served lowest `priority` first, then in arrival order; a running read
     * is never pre-empted.
     */
    async slot<T>(fn: () => Promise<T>, priority = 0): Promise<T> {
        const seq = this.waiterSeq++;
        while (this.active >= Math.max(1, this.opts.concurrency ?? 4))
            await new Promise<void>((wake) => this.waiters.push({ priority, seq, wake }));
        this.active++;
        try {
            return await fn();
        } finally {
            this.active--;
            let next = -1;
            this.waiters.forEach((w, i) => {
                const best = this.waiters[next];
                if (
                    next < 0 ||
                    w.priority < best.priority ||
                    (w.priority === best.priority && w.seq < best.seq)
                )
                    next = i;
            });
            if (next >= 0) this.waiters.splice(next, 1)[0].wake();
        }
    }

    /**
     * A small text object, fetched once and remembered in memory and in the message cache, so a reloaded worker
     * reads a published inventory from disk instead of the network. A failure is forgotten so the next call tries
     * again. Memory holds at most `textEntries` objects and `textBytes` characters, least recently used out first.
     */
    text(url: string): Promise<string> {
        let p = this.texts.get(url);
        if (p) {
            this.texts.touch(url);
            return p;
        }
        const key = `${url}@text`;
        p = (async () => {
            const held = await Promise.resolve(this.opts.cache.get(key)).catch(() => null);
            if (held) return new TextDecoder().decode(held);
            return this.slot(async () => {
                const res = await this.fetchImpl(url);
                if (!res.ok) throw new ModelHttpError(res.status, url);
                const text = await res.text();
                this.stats.bytesFetched += text.length;
                this.stats.requests++;
                // A failed write only costs a later re-download.
                Promise.resolve(this.opts.cache.put(key, new TextEncoder().encode(text))).catch(() => {});
                return text;
            });
        })();
        const created = p;
        created.then(
            (text) => {
                if (this.texts.get(url) !== created) return;
                this.textSizes.set(url, text.length);
                this.textUsed += text.length;
                const budget = this.opts.textBytes ?? 16 * 1024 * 1024;
                for (const other of this.texts.keys()) {
                    if (this.textUsed <= budget) break;
                    if (other !== url) this.dropText(other);
                }
            },
            () => {
                if (this.texts.get(url) === created) this.dropText(url);
            },
        );
        this.texts.set(url, p);
        const max = this.opts.textEntries ?? 64;
        while (this.texts.size > max) this.dropText(this.texts.keys().next().value!);
        return p;
    }

    private dropText(url: string): void {
        this.texts.delete(url);
        this.forgetTextSize(url);
    }

    private forgetTextSize(url: string): void {
        const size = this.textSizes.get(url);
        if (size === undefined) return;
        this.textUsed -= size;
        this.textSizes.delete(url);
    }

    /**
     * Read ranges (memory, then Cache Storage, then the network), merging ones that touch into a single
     * request. Returns the bytes per input range, in order, and the bytes that came over the network.
     * `check` throws when the job was cancelled; it runs before each request. When the caller passes a
     * `signal` (aborted on cancel), the read's fetch is aborted once every consumer of the shared read
     * has aborted, and an aborted read is never written to the cache. `priority` orders the read's
     * requests among those waiting for a fetch place (lower is more urgent).
     */
    async readRanges(
        ranges: readonly ModelRange[],
        check: () => void = () => {},
        onProgress?: (done: number, total: number) => void,
        signal?: AbortSignal,
        priority = 0,
    ): Promise<{ bytes: Uint8Array[]; fetched: number }> {
        check();
        // Overview and detail request the same source messages in recipe order. Register before
        // any cache lookup can yield, so both jobs share the read even on a cold cache.
        const key = JSON.stringify(ranges);
        const consumer: RangeConsumer = { check, onProgress, signal, priority };
        /** Ends the shared read when no consumer is left that has not aborted; one without a signal never aborts. */
        const whenAllAborted = (entry: PendingRead) => {
            for (const other of entry.consumers) if (!other.signal?.aborted) return;
            entry.controller.abort();
        };
        const listen = (entry: PendingRead) => {
            if (!signal) return;
            consumer.onAbort = () => whenAllAborted(entry);
            signal.addEventListener('abort', consumer.onAbort, { once: true });
            whenAllAborted(entry); // the signal may already have aborted
        };
        let pending = this.reads.get(key);
        // A read whose fetch was already aborted would end as cancelled for a live consumer; start a fresh one.
        if (pending?.controller.signal.aborted) pending = undefined;
        const joined = pending !== undefined;
        if (!pending) {
            const entry: PendingRead = {
                consumers: new Set([consumer]),
                controller: new AbortController(),
                done: 0,
                total: ranges.length,
                charged: false,
                promise: Promise.resolve({ bytes: [], fetched: 0 }),
            };
            listen(entry);
            const alive = () => {
                for (const reader of entry.consumers) {
                    if (reader.signal?.aborted) continue;
                    try {
                        reader.check();
                        return;
                    } catch (error) {
                        if (!(error instanceof ModelCancelled)) throw error;
                    }
                }
                throw new ModelCancelled();
            };
            entry.promise = Promise.resolve()
                .then(() =>
                    this.readRangesOnce(
                        ranges,
                        alive,
                        (done, total) => {
                            entry.done = done;
                            entry.total = total;
                            for (const reader of entry.consumers) {
                                if (reader.signal?.aborted) continue;
                                try {
                                    reader.check();
                                    reader.onProgress?.(done, total);
                                } catch (error) {
                                    if (!(error instanceof ModelCancelled)) throw error;
                                }
                            }
                        },
                        entry.controller.signal,
                        () => {
                            let best = Infinity;
                            for (const reader of entry.consumers)
                                if (!reader.signal?.aborted) best = Math.min(best, reader.priority);
                            return best === Infinity ? priority : best;
                        },
                    ),
                )
                .finally(() => {
                    if (this.reads.get(key) === entry) this.reads.delete(key);
                });
            this.reads.set(key, (pending = entry));
        } else {
            pending.consumers.add(consumer);
            listen(pending);
        }
        try {
            if (joined) onProgress?.(pending.done, pending.total);
            const result = await pending.promise;
            check();
            // Attribute a shared response only once, to the first consumer still interested.
            const fetched = pending.charged ? 0 : result.fetched;
            pending.charged = true;
            return { bytes: result.bytes, fetched };
        } finally {
            pending.consumers.delete(consumer);
            if (consumer.onAbort) signal?.removeEventListener('abort', consumer.onAbort);
        }
    }

    private async readRangesOnce(
        ranges: readonly ModelRange[],
        check: () => void,
        onProgress: (done: number, total: number) => void,
        signal?: AbortSignal,
        priority: () => number = () => 0,
    ): Promise<{ bytes: Uint8Array[]; fetched: number }> {
        const keyOf = (r: ModelRange) => `${r.url}@${r.start}-${r.end ?? ''}`;
        const out: Uint8Array[] = new Array(ranges.length);
        const missing: number[] = [];
        // Look every range up at once: a field of many inputs would otherwise wait for one disk read after another.
        const hits = await Promise.all(ranges.map((r) => this.opts.cache.get(keyOf(r))));
        for (let k = 0; k < ranges.length; k++) {
            const hit = hits[k];
            if (hit) out[k] = hit;
            else missing.push(k);
        }
        let completed = ranges.length - missing.length;
        onProgress?.(completed, ranges.length);
        let fetched = 0;
        // Group runs of adjacent ranges in the same object.
        const order = [...missing].sort(
            (a, b) => ranges[a].url.localeCompare(ranges[b].url) || ranges[a].start - ranges[b].start,
        );
        const runs: number[][] = [];
        for (const k of order) {
            const run = runs[runs.length - 1];
            const last = run ? ranges[run[run.length - 1]] : null;
            const cur = ranges[k];
            if (last && last.url === cur.url && last.end !== null && last.end + 1 === cur.start) run.push(k);
            else runs.push([k]);
        }
        await Promise.all(
            runs.map((run) =>
                this.slot(async () => {
                    check();
                    const first = ranges[run[0]];
                    const last = ranges[run[run.length - 1]];
                    let buf: Uint8Array;
                    try {
                        // `no-store`: the message cache keeps these bytes already, and Chrome lets only one request
                        // at a time write a URL's HTTP cache entry, so parallel reads of one object would queue.
                        const res = await this.fetchImpl(first.url, {
                            headers: { Range: `bytes=${first.start}-${last.end ?? ''}` },
                            signal,
                            cache: 'no-store',
                        });
                        if (!res.ok) throw new ModelHttpError(res.status, first.url);
                        buf = new Uint8Array(await res.arrayBuffer());
                    } catch (error) {
                        // The job was cancelled mid-download: the read ends as cancelled, never as a network error.
                        if ((error as Error)?.name === 'AbortError') throw new ModelCancelled();
                        throw error;
                    }
                    fetched += buf.byteLength;
                    this.stats.bytesFetched += buf.byteLength;
                    this.stats.requests++;
                    for (const k of run) {
                        const r = ranges[k];
                        // A run of one range answered with exactly its bytes is the whole response: no copy.
                        const msg =
                            run.length === 1 && r.end !== null && buf.byteLength === r.end - r.start + 1
                                ? buf
                                : buf.slice(
                                      r.start - first.start,
                                      r.end === null ? undefined : r.end - first.start + 1,
                                  );
                        out[k] = msg;
                        onProgress?.(++completed, ranges.length);
                        // An aborted read is never written to the cache.
                        if (signal?.aborted) continue;
                        // A failed write only costs a later re-download.
                        Promise.resolve(this.opts.cache.put(keyOf(r), msg, signal, priority())).catch(
                            () => {},
                        );
                    }
                }, priority()),
            ),
        );
        return { bytes: out, fetched };
    }
}
