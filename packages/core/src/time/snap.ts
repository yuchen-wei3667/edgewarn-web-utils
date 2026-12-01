import type { TimeFrame } from './listing.ts';

/**
 * `nearest` takes the closest frame (ties go to the older one); `before` the newest frame at or before
 * the target; `after` the oldest frame at or after it. Radar and satellite usually want `nearest`;
 * observations and anything that must not show the future want `before`.
 */
export type SnapMode = 'nearest' | 'before' | 'after';

export interface SnapOptions {
    mode?: SnapMode;
    /** Refuse a frame further than this from the target. Default: any distance. */
    maxOffsetMs?: number;
}

export interface FrameSnap<T> {
    frame: TimeFrame<T>;
    /** Index of the frame in the sorted list that was passed. */
    index: number;
    /** `frame.timeMs - targetMs`: negative when the frame is older than the clock. */
    offsetMs: number;
}

/** Index of the first frame with `timeMs >= targetMs` (frames sorted oldest first). */
function lowerBound<T>(frames: readonly TimeFrame<T>[], targetMs: number): number {
    let lo = 0;
    let hi = frames.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (frames[mid].timeMs < targetMs) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/**
 * The frame a layer shows for the clock time `targetMs`, and how far it is from it. `frames` must be
 * sorted oldest first (as every {@link TimeListing} returns them). Null when no frame qualifies.
 */
export function snapToFrame<T>(
    frames: readonly TimeFrame<T>[],
    targetMs: number,
    opts: SnapOptions = {},
): FrameSnap<T> | null {
    if (!frames.length || !Number.isFinite(targetMs)) return null;
    const mode = opts.mode ?? 'nearest';
    const max = opts.maxOffsetMs ?? Infinity;
    const i = lowerBound(frames, targetMs);
    const exact = i < frames.length && frames[i].timeMs === targetMs;
    let index: number;
    if (mode === 'after' || exact) index = i;
    else if (mode === 'before') index = i - 1;
    else {
        const older = i - 1;
        if (older < 0) index = i;
        else if (i >= frames.length) index = older;
        else index = targetMs - frames[older].timeMs <= frames[i].timeMs - targetMs ? older : i;
    }
    if (index < 0 || index >= frames.length) return null;
    const frame = frames[index];
    const offsetMs = frame.timeMs - targetMs;
    if (Math.abs(offsetMs) > max) return null;
    return { frame, index, offsetMs };
}

/** Snap each source's frames to one clock time: one entry per source, null where nothing qualifies. */
export function snapAll<T>(
    sources: Readonly<Record<string, readonly TimeFrame<T>[]>>,
    targetMs: number,
    optsFor: (source: string) => SnapOptions = () => ({}),
): Record<string, FrameSnap<T> | null> {
    const out: Record<string, FrameSnap<T> | null> = {};
    for (const [name, frames] of Object.entries(sources))
        out[name] = snapToFrame(frames, targetMs, optsFor(name));
    return out;
}

/**
 * A short label for a snap offset: `0 min`, `-4 min`, `+1 h 05 min`. Seconds round to the nearest
 * minute, so a scan 20 s off the clock reads `0 min`.
 */
export function formatSnapOffset(offsetMs: number): string {
    if (!Number.isFinite(offsetMs)) return '';
    const minutes = Math.round(Math.abs(offsetMs) / 60_000);
    if (minutes === 0) return '0 min';
    const sign = offsetMs < 0 ? '-' : '+';
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return h ? `${sign}${h} h ${String(m).padStart(2, '0')} min` : `${sign}${m} min`;
}
