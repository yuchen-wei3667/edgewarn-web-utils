/**
 * What is known about one feed without a server watching it: the newest good time it has served and
 * its last failure. Records are plain data, updated by pure functions, so the host can keep them in
 * any store and a late model run reads as late, not broken.
 */

export interface SourceHealth {
    source: string;
    /** Newest frame time the source has listed, epoch ms. */
    newestGoodMs: number | null;
    /** When a listing last succeeded, epoch ms. */
    lastSuccessMs: number | null;
    /** When a listing last failed, epoch ms. */
    lastFailureMs: number | null;
    /** Message of the last failure, kept after later successes. */
    lastError: string | null;
    /** Failures since the last success. */
    consecutiveFailures: number;
}

/**
 * `unknown`: no listing has succeeded yet. `ok`: newest frame inside the expected delay. `late`: overdue, but the feed
 * answers. `stale`: far overdue. `empty`: the feed answers with no frames. `failing`: the last
 * listings failed.
 */
export type SourceHealthState = 'unknown' | 'ok' | 'late' | 'stale' | 'empty' | 'failing';

export interface SourceHealthPolicy {
    /** Time between frames (a volume, a scan, a model cycle). */
    cadenceMs: number;
    /** Delay between a frame's valid time and its arrival in the bucket. Default 0. */
    latencyMs?: number;
    /** Late after latency + lateFactor cadences without a newer frame. Default 1.5. */
    lateFactor?: number;
    /** Stale after latency + staleFactor cadences. Default 4. */
    staleFactor?: number;
    /** Failing after this many failures in a row. Default 2, so one dropped request is not an outage. */
    failingAfter?: number;
}

export interface SourceHealthReading {
    state: SourceHealthState;
    /** `now - newestGoodMs`, or null with no good frame. */
    ageMs: number | null;
    /** How far past the late threshold the newest frame is (0 when not late). */
    overdueMs: number;
}

export function emptySourceHealth(source: string): SourceHealth {
    return {
        source,
        newestGoodMs: null,
        lastSuccessMs: null,
        lastFailureMs: null,
        lastError: null,
        consecutiveFailures: 0,
    };
}

/** After a listing succeeded. `newestFrameMs` null means the listing held no frames; an older frame never rewinds the record. */
export function recordListingSuccess(
    health: SourceHealth,
    checkedAtMs: number,
    newestFrameMs: number | null,
): SourceHealth {
    const newest =
        newestFrameMs === null || !Number.isFinite(newestFrameMs)
            ? health.newestGoodMs
            : Math.max(newestFrameMs, health.newestGoodMs ?? -Infinity);
    return { ...health, newestGoodMs: newest, lastSuccessMs: checkedAtMs, consecutiveFailures: 0 };
}

/** After a listing failed. */
export function recordListingFailure(
    health: SourceHealth,
    checkedAtMs: number,
    error: unknown,
): SourceHealth {
    const message = error instanceof Error ? error.message : String(error);
    return {
        ...health,
        lastFailureMs: checkedAtMs,
        lastError: message,
        consecutiveFailures: health.consecutiveFailures + 1,
    };
}

/** Record a listing result: the newest of `frames` counts as the newest good time. */
export function recordFrames(
    health: SourceHealth,
    checkedAtMs: number,
    frames: readonly { timeMs: number }[],
): SourceHealth {
    let newest: number | null = null;
    for (const f of frames)
        if (Number.isFinite(f.timeMs) && (newest === null || f.timeMs > newest)) newest = f.timeMs;
    return recordListingSuccess(health, checkedAtMs, newest);
}

/** Read a record against a policy at `nowMs`. */
export function readSourceHealth(
    health: SourceHealth,
    nowMs: number,
    policy: SourceHealthPolicy,
): SourceHealthReading {
    const latency = policy.latencyMs ?? 0;
    const lateAt = latency + (policy.lateFactor ?? 1.5) * policy.cadenceMs;
    const staleAt = latency + (policy.staleFactor ?? 4) * policy.cadenceMs;
    const ageMs = health.newestGoodMs === null ? null : nowMs - health.newestGoodMs;
    const overdueMs = ageMs === null ? 0 : Math.max(0, ageMs - lateAt);
    let state: SourceHealthState;
    if (health.consecutiveFailures >= (policy.failingAfter ?? 2)) state = 'failing';
    else if (health.lastSuccessMs === null) state = 'unknown';
    else if (ageMs === null) state = 'empty';
    else if (ageMs > staleAt) state = 'stale';
    else if (ageMs > lateAt) state = 'late';
    else state = 'ok';
    return { state, ageMs, overdueMs };
}
