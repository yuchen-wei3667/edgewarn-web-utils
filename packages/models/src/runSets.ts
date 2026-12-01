import { HOUR_MS, runCycle } from './listing.ts';
import type { ModelRunInfo } from './listing.ts';
import { cycleInitsBetween, formatRunStep, snapRunStep } from './archive.ts';
import type { RunStepSnap, SnapRunOptions } from './archive.ts';
import { memberIds, memberLabel } from './ensemble.ts';
import type { ModelDataset } from './datasets.ts';

/**
 * Sets of runs and members to lay out side by side: dprog/dt (successive runs of one model, all valid at
 * the same time, to see how the forecast trended) and postage stamps (every member of an ensemble, or
 * several models, at one valid time). No requests: hosts pass the runs they listed.
 */

/** One run's step at the set's valid time. */
export interface RunSetEntry {
    run: ModelRunInfo;
    /** Lead, minutes since the run's cycle. */
    minutes: number;
    validMs: number;
    /** `F06 from 12Z`. */
    label: string;
}

export interface RunSetOptions {
    /** Most runs to return. Default 8. */
    count?: number;
    /** A field whose steps are thinner than the run's (NBM). */
    fieldId?: string | null;
    /** Skip leads shorter than this, minutes (spin-up). Default the dataset's first step. */
    minLeadMinutes?: number;
    /** Skip leads longer than this, minutes. Default the whole run. */
    maxLeadMinutes?: number;
}

function stepsOf(
    dataset: ModelDataset,
    fieldId: string | null | undefined,
    initMs: number,
): readonly number[] {
    const cycle = runCycle(initMs);
    return dataset.fieldSteps(fieldId, cycle) ?? dataset.stepsFor(cycle);
}

/** Longest lead any cycle of the dataset reaches, minutes. */
export function longestLeadMinutes(dataset: ModelDataset): number {
    let longest = 0;
    for (const cycle of dataset.cycleHours) longest = Math.max(longest, dataset.stepsFor(cycle).at(-1) ?? 0);
    return longest;
}

function leadFits(
    dataset: ModelDataset,
    initMs: number,
    validMs: number,
    opts: RunSetOptions,
): number | null {
    const lead = (validMs - initMs) / 60_000;
    if (lead < (opts.minLeadMinutes ?? dataset.minStep * 60)) return null;
    if (opts.maxLeadMinutes !== undefined && lead > opts.maxLeadMinutes) return null;
    return stepsOf(dataset, opts.fieldId, initMs).includes(lead) ? lead : null;
}

/**
 * Init times whose runs have a step at exactly `validMs`, newest (shortest lead) first, up to `count`.
 * This is what to list or probe before building a dprog/dt set; days outside the archive are left out.
 */
export function dprogdtInits(dataset: ModelDataset, validMs: number, opts: RunSetOptions = {}): number[] {
    const count = opts.count ?? 8;
    const reach = Math.min(longestLeadMinutes(dataset), opts.maxLeadMinutes ?? Infinity) * 60_000;
    const start = Math.floor((validMs - reach) / HOUR_MS) * HOUR_MS;
    const inits = cycleInitsBetween(dataset, start, validMs, Number.MAX_SAFE_INTEGER);
    const out: number[] = [];
    for (let k = inits.length - 1; k >= 0 && out.length < count; k--)
        if (leadFits(dataset, inits[k], validMs, opts) !== null) out.push(inits[k]);
    return out;
}

/**
 * dprog/dt: the published runs that show `validMs` at an exact step, newest first, up to `count`.
 * `runs` may come in any order; a run whose step is not out yet is left out.
 */
export function dprogdtRunSet(
    dataset: ModelDataset,
    runs: readonly ModelRunInfo[],
    validMs: number,
    opts: RunSetOptions = {},
): RunSetEntry[] {
    const out: RunSetEntry[] = [];
    for (const run of [...runs].sort((a, b) => b.initMs - a.initMs)) {
        if (out.length === (opts.count ?? 8)) break;
        const minutes = leadFits(dataset, run.initMs, validMs, opts);
        if (minutes === null) continue;
        const file = dataset.fileIndexOf(minutes);
        if (file >= run.published || file > run.maxSteps) continue;
        out.push({ run, minutes, validMs, label: formatRunStep(run.initMs, minutes) });
    }
    return out;
}

/** One panel of an ensemble postage-stamp set. */
export interface PostageStamp {
    member: number;
    /** `Control`, `Member 07`. */
    label: string;
}

export interface PostageStampSet extends RunSetEntry {
    stamps: PostageStamp[];
}

/**
 * Every member of an ensemble run at `validMs`, control first: the run and step come from
 * {@link snapRunStep}, so the set shows the newest run that reaches the time. Null for a deterministic
 * dataset or when no run qualifies. `members` limits the set (in the order given).
 */
export function postageStampSet(
    dataset: ModelDataset,
    runs: readonly ModelRunInfo[],
    validMs: number,
    opts: SnapRunOptions & { members?: readonly number[] } = {},
): PostageStampSet | null {
    if (!dataset.ensemble) return null;
    const snap = snapRunStep(dataset, runs, validMs, opts);
    if (!snap) return null;
    const all = memberIds(dataset.ensemble);
    const members = opts.members ? opts.members.filter((m) => all.includes(m)) : all;
    return {
        run: snap.run,
        minutes: snap.minutes,
        validMs: snap.validMs,
        label: formatRunStep(snap.run.initMs, snap.minutes),
        stamps: members.map((member) => ({ member, label: memberLabel(member) })),
    };
}

/** One model in a multi-model set: its step at the valid time, or null when none of its runs reach it. */
export interface ModelStamp {
    datasetId: string;
    snap: RunStepSnap | null;
    label: string | null;
}

/** Several models at one valid time, each from its newest run that reaches it, in the order given. */
export function modelStampSet(
    entries: readonly { dataset: ModelDataset; runs: readonly ModelRunInfo[] }[],
    validMs: number,
    opts: SnapRunOptions = {},
): ModelStamp[] {
    return entries.map(({ dataset, runs }) => {
        const snap = snapRunStep(dataset, runs, validMs, opts);
        return {
            datasetId: dataset.id,
            snap,
            label: snap ? `${dataset.shortLabel} ${formatRunStep(snap.run.initMs, snap.minutes)}` : null,
        };
    });
}
