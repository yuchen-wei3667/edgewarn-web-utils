import type { TimeListing } from '@edgewarn/web-utils/time';
import { HOUR_MS, countPublishedSteps, runCycle } from './listing.ts';
import type { ModelProbe, ModelRunInfo } from './listing.ts';
import type { ModelDataset } from './datasets.ts';

/**
 * Runs of a model on any date in its archive, not only the last day: the cycles a date range holds,
 * how far each was published, and the run and step that show a valid time.
 */

/** Never enumerate more cycles than this in one call (a month of hourly HRRR runs is 744). */
export const MAX_ENUMERATED_RUNS = 800;
/** Runs probed at once while counting published steps. */
export const RUN_PROBE_CONCURRENCY = 4;

const DAY_MS = 86_400_000;

function utcDayMs(day: string | undefined): number | null {
    if (!day) return null;
    const [y, m, d] = day.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
}

/** Epoch ms of the dataset's first archived day, or null when it has not been recorded. */
export function modelArchiveStartMs(dataset: ModelDataset): number | null {
    return utcDayMs(dataset.access.archiveStart);
}

/** Epoch ms of the end of a retired dataset's last archived day (exclusive), or null while it still runs. */
export function modelArchiveEndMs(dataset: ModelDataset): number | null {
    const last = utcDayMs(dataset.access.archiveEnd);
    return last === null ? null : last + DAY_MS;
}

/** False when the dataset's archive rules out a run at `initMs`; true otherwise (also when its start is not recorded). */
export function modelArchiveCovers(dataset: ModelDataset, initMs: number): boolean {
    const start = modelArchiveStartMs(dataset);
    const end = modelArchiveEndMs(dataset);
    return Number.isFinite(initMs) && (start === null || initMs >= start) && (end === null || initMs < end);
}

/**
 * Init times of every cycle the dataset runs inside `[startMs, endMs]`, ascending, days outside its
 * archive excluded. No requests. Throws when the range is reversed or holds more than `maxRuns` cycles.
 */
export function cycleInitsBetween(
    dataset: ModelDataset,
    startMs: number,
    endMs: number,
    maxRuns = MAX_ENUMERATED_RUNS,
): number[] {
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) throw new RangeError('Run range is not finite');
    if (endMs < startMs) throw new RangeError('Run range ends before it starts');
    const out: number[] = [];
    const archiveStart = modelArchiveStartMs(dataset) ?? -Infinity;
    const last = Math.min(endMs, (modelArchiveEndMs(dataset) ?? Infinity) - 1);
    for (let t = Math.ceil(Math.max(startMs, archiveStart) / HOUR_MS) * HOUR_MS; t <= last; t += HOUR_MS) {
        if (!dataset.cycleHours.includes(runCycle(t))) continue;
        if (out.length === maxRuns) throw new RangeError(`Run range holds more than ${maxRuns} cycles`);
        out.push(t);
    }
    return out;
}

/** Cycle init times of one UTC day (the day holding `dayMs`). */
export function cycleInitsOnDay(dataset: ModelDataset, dayMs: number): number[] {
    const start = Math.floor(dayMs / DAY_MS) * DAY_MS;
    return cycleInitsBetween(dataset, start, start + DAY_MS - 1);
}

export interface ListRunsOptions {
    signal?: AbortSignal;
    /** Keep runs with nothing published (`published: 0`). Default false. */
    includeMissing?: boolean;
    /** Runs probed at once. Default {@link RUN_PROBE_CONCURRENCY}. */
    concurrency?: number;
    maxRuns?: number;
}

/**
 * Runs inside `[startMs, endMs]`, oldest first, each with how far it was published. Archived runs are
 * complete, so this costs a bucket listing (or a few probes) per run. A host error rejects the call.
 */
export async function listRunsBetween(
    dataset: ModelDataset,
    startMs: number,
    endMs: number,
    probe: ModelProbe,
    opts: ListRunsOptions = {},
): Promise<ModelRunInfo[]> {
    const inits = cycleInitsBetween(dataset, startMs, endMs, opts.maxRuns);
    const runs: ModelRunInfo[] = new Array(inits.length);
    let next = 0;
    const worker = async () => {
        while (next < inits.length) {
            const k = next++;
            opts.signal?.throwIfAborted();
            const initMs = inits[k];
            runs[k] = {
                initMs,
                maxSteps: dataset.runSteps(runCycle(initMs)),
                published: await countPublishedSteps(dataset, initMs, probe, opts.signal),
            };
        }
    };
    const n = Math.max(1, Math.min(opts.concurrency ?? RUN_PROBE_CONCURRENCY, inits.length));
    await Promise.all(Array.from({ length: n }, worker));
    return opts.includeMissing ? runs : runs.filter((r) => r.published > 0);
}

/** A dataset's runs as a time listing: one frame per published run, at its init time, id `YYYYMMDDHH`. */
export function modelRunTimeListing(
    dataset: ModelDataset,
    probe: ModelProbe,
    opts: Omit<ListRunsOptions, 'signal' | 'includeMissing'> = {},
): TimeListing<ModelRunInfo> {
    return {
        source: `model:${dataset.id}`,
        async list(range, o = {}) {
            const runs = await listRunsBetween(dataset, range.startMs, range.endMs, probe, {
                ...opts,
                signal: o.signal,
            });
            return runs.map((run) => ({ id: runId(run.initMs), timeMs: run.initMs, item: run }));
        },
    };
}

/** `YYYYMMDDHH` of an init time. */
export function runId(initMs: number): string {
    const iso = new Date(initMs).toISOString();
    return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}`;
}

export interface RunStepSnap {
    run: ModelRunInfo;
    /** Minutes since the run's cycle. */
    minutes: number;
    /** Valid time of the step, epoch ms. */
    validMs: number;
    /** `validMs - targetMs`: negative when the step is older than the clock. */
    offsetMs: number;
}

export interface SnapRunOptions {
    /** A field whose steps are thinner than the run's (NBM). */
    fieldId?: string | null;
    /** The earliest lead to use, in minutes: 0 for analyses, more to skip spin-up. Default the dataset's first step. */
    minLeadMinutes?: number;
    /** Largest lead to accept, in minutes. Default the whole run. */
    maxLeadMinutes?: number;
    /** Refuse a step further than this from the clock. Default: the spacing of the run's steps there. */
    maxOffsetMs?: number;
}

/**
 * The run and step that show valid time `targetMs`: the newest published run that has a step at or
 * before the target and close enough to it, preferring the shortest lead. `runs` may come in any order.
 * Null when no run qualifies. This is what labels a layer `F03 from 12Z`.
 */
export function snapRunStep(
    dataset: ModelDataset,
    runs: readonly ModelRunInfo[],
    targetMs: number,
    opts: SnapRunOptions = {},
): RunStepSnap | null {
    const minLead = opts.minLeadMinutes ?? dataset.minStep * 60;
    const newestFirst = [...runs].filter((r) => r.initMs <= targetMs).sort((a, b) => b.initMs - a.initMs);
    for (const run of newestFirst) {
        const cycle = runCycle(run.initMs);
        const steps = dataset.fieldSteps(opts.fieldId, cycle) ?? dataset.stepsFor(cycle);
        const lead = (targetMs - run.initMs) / 60_000;
        let pick = -1;
        for (let k = 0; k < steps.length && steps[k] <= lead; k++) {
            const m = steps[k];
            if (m < minLead || (opts.maxLeadMinutes !== undefined && m > opts.maxLeadMinutes)) continue;
            if (dataset.fileIndexOf(m) >= run.published || dataset.fileIndexOf(m) > run.maxSteps) break;
            pick = k;
        }
        if (pick < 0) continue;
        const minutes = steps[pick];
        const validMs = run.initMs + minutes * 60_000;
        const spacing = ((steps[pick + 1] ?? minutes + dataset.stepMinutes) - minutes) * 60_000;
        if (targetMs - validMs >= (opts.maxOffsetMs ?? spacing)) continue;
        return { run, minutes, validMs, offsetMs: validMs - targetMs };
    }
    return null;
}

/** `F03 from 12Z`, `F003 from 00Z` (three digits past 99 hours), `F01:15 from 06Z` for a sub-hourly step. */
export function formatRunStep(initMs: number, minutes: number): string {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    const hours = String(h).padStart(h > 99 ? 3 : 2, '0');
    const cycle = String(new Date(initMs).getUTCHours()).padStart(2, '0');
    return `F${hours}${m ? `:${String(m).padStart(2, '0')}` : ''} from ${cycle}Z`;
}
