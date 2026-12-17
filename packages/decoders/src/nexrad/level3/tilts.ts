import { LEVEL3_PRODUCT_LETTER } from '../catalog.ts';
import type { Level3Header } from './digitalRadial.ts';

/** One Level III product of a volume (one moment at one tilt) and its header. */
export interface Level3Tilt {
    moment: string;
    product: string;
    header: Level3Header;
    /** When the product's cut started, ms since epoch. Absent, the group has no start. */
    startMs?: number;
}

/** One elevation as a card lists it. */
export interface ElevationSummary {
    id: number;
    nominalAngle: number;
    moments: string[];
    paired: boolean;
    cuts: number[];
    /** Level III: when the cut started, ms since epoch (the earliest of its products). */
    startMs?: number;
}

const MOMENT_ORDER = Object.keys(LEVEL3_PRODUCT_LETTER);

/**
 * The tilts as the card's elevations: the products of one cut (reflectivity, velocity, dual-pol) are one entry, keyed
 * by the header's elevation number, which counts a split cut's two sweeps as one, like the Level II elevation ids.
 */
export function groupTilts(
    tilts: readonly Level3Tilt[],
): Array<ElevationSummary & { members: readonly Level3Tilt[] }> {
    const byNumber = new Map<number, Level3Tilt[]>();
    for (const tilt of tilts) {
        const n = tilt.header.elevationNumber;
        byNumber.set(n, [...(byNumber.get(n) ?? []), tilt]);
    }
    return [...byNumber.entries()]
        .sort(([a], [b]) => a - b)
        .map(([elevationNumber, group]) => {
            const members = [...group].sort(
                (a, b) => MOMENT_ORDER.indexOf(a.moment) - MOMENT_ORDER.indexOf(b.moment),
            );
            const starts = members.map((t) => t.startMs).filter((ms): ms is number => ms !== undefined);
            return {
                id: elevationNumber - 1,
                nominalAngle: members[0].header.elevation,
                moments: MOMENT_ORDER.filter((m) => members.some((t) => t.moment === m)),
                paired: false,
                cuts: [elevationNumber],
                ...(starts.length ? { startMs: Math.min(...starts) } : {}),
                members,
            };
        });
}
