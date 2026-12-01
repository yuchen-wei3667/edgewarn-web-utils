/**
 * One listing shape for every time-based source (radar volumes, satellite scans, MRMS grids, model
 * runs, observations). Each source keeps its own listing code; an adapter wraps it as a
 * {@link TimeListing} so a clock can ask every layer the same question: which frames exist in this
 * range.
 */

export const DAY_MS = 86_400_000;

/** One time a source has data for. `item` is the source's own listing record (an S3 object, a run...). */
export interface TimeFrame<T = unknown> {
    /** Unique within the source: a key, a timestamp, a run id. */
    id: string;
    /** Valid time, epoch ms (UTC). */
    timeMs: number;
    item: T;
}

/** Half-open in spirit but inclusive at both ends: `startMs <= timeMs <= endMs`. */
export interface TimeRange {
    startMs: number;
    endMs: number;
}

export interface TimeListOptions {
    signal?: AbortSignal;
}

export interface TimeListing<T = unknown> {
    /** Stable name of the source, for health records and labels. */
    readonly source: string;
    /** Frames inside `range`, oldest first, without repeated ids. */
    list(range: TimeRange, opts?: TimeListOptions): Promise<TimeFrame<T>[]>;
}

/** Frames oldest first, one per id (the later duplicate wins), invalid times dropped. */
export function normalizeFrames<T>(frames: Iterable<TimeFrame<T>>): TimeFrame<T>[] {
    const byId = new Map<string, TimeFrame<T>>();
    for (const frame of frames) if (Number.isFinite(frame.timeMs)) byId.set(frame.id, frame);
    return [...byId.values()].sort((a, b) => a.timeMs - b.timeMs || a.id.localeCompare(b.id));
}

/** Frames whose time is inside `range`, both ends included. */
export function framesInRange<T>(frames: readonly TimeFrame<T>[], range: TimeRange): TimeFrame<T>[] {
    return frames.filter((f) => f.timeMs >= range.startMs && f.timeMs <= range.endMs);
}

/**
 * UTC midnights of every day that touches `range`, oldest first. Throws when the range is reversed,
 * not finite, or spans more than `maxDays` days, so a wrong range never lists a year of S3 keys.
 */
export function utcDaysInRange(range: TimeRange, maxDays = 31): Date[] {
    if (!Number.isFinite(range.startMs) || !Number.isFinite(range.endMs))
        throw new RangeError('Time range is not finite');
    if (range.endMs < range.startMs) throw new RangeError('Time range ends before it starts');
    const first = Math.floor(range.startMs / DAY_MS);
    const last = Math.floor(range.endMs / DAY_MS);
    if (last - first + 1 > maxDays) throw new RangeError(`Time range spans more than ${maxDays} days`);
    const days: Date[] = [];
    for (let d = first; d <= last; d++) days.push(new Date(d * DAY_MS));
    return days;
}

export interface DailyListingSpec<T> {
    source: string;
    /** Every record of one UTC day (the day's midnight is passed). */
    listDay(day: Date, opts: TimeListOptions): Promise<readonly T[]>;
    /** Epoch ms of a record, or NaN/null to skip it. */
    timeOf(item: T): number | null;
    idOf(item: T): string;
    /** Longest range one call may list. Default 31 days. */
    maxDays?: number;
}

/** A listing over a source that lists one UTC day at a time (NEXRAD, MRMS, most S3 buckets). */
export function dailyTimeListing<T>(spec: DailyListingSpec<T>): TimeListing<T> {
    return {
        source: spec.source,
        async list(range, opts = {}) {
            const out: TimeFrame<T>[] = [];
            for (const day of utcDaysInRange(range, spec.maxDays)) {
                opts.signal?.throwIfAborted();
                for (const item of await spec.listDay(day, opts)) {
                    const timeMs = spec.timeOf(item);
                    if (timeMs !== null) out.push({ id: spec.idOf(item), timeMs, item });
                }
            }
            return framesInRange(normalizeFrames(out), range);
        },
    };
}

/** A listing over frames already in hand (a fixture, a feed that returns everything at once). */
export function staticTimeListing<T>(source: string, frames: readonly TimeFrame<T>[]): TimeListing<T> {
    const sorted = normalizeFrames(frames);
    return { source, list: async (range) => framesInRange(sorted, range) };
}
