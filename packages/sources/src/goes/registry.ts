import type { DataSourceEntry } from '@edgewarn/web-utils/net';
import { dayToMs } from '@edgewarn/web-utils/net';

/** A GOES-R satellite's bucket, file-name tag and slot. */
export interface GoesSatelliteEntry extends DataSourceEntry {
    /** Number in the satellite's name: 16, 17, 18, 19. */
    number: 16 | 17 | 18 | 19;
    /** Tag in file names (`G16`), the `satellite` listing option. */
    tag: string;
    /** The slot it held or holds. */
    slot: 'east' | 'west';
    /** UTC days it was the operational satellite in its slot: from inclusive, to exclusive (null: still is). */
    operational: { from: string; to: string | null };
}

const MIN = 60_000;
const ATTRIBUTION = 'NOAA GOES-R via the AWS Open Data Registry';

function satellite(
    n: 16 | 17 | 18 | 19,
    slot: 'east' | 'west',
    archiveStart: string,
    archiveEnd: string | null,
    operational: { from: string; to: string | null },
): GoesSatelliteEntry {
    return {
        id: `goes-${n}`,
        label: `GOES-${n}`,
        kind: 'satellite',
        provider: 'NOAA NESDIS',
        origin: `https://noaa-goes${n}.s3.amazonaws.com`,
        history: true,
        archiveStart,
        archiveEnd,
        corsVerifiedOn: '2026-12-01',
        listing: 'hourly',
        cadenceMs: 5 * MIN,
        latencyMs: 2 * MIN,
        attribution: ATTRIBUTION,
        number: n,
        tag: `G${n}`,
        slot,
        operational,
    };
}

/**
 * ABI Level 2 cloud and moisture imagery by satellite. The archive dates are the first and last days
 * of CONUS CMIP files in each bucket. A satellite's archive starts during checkout, months before it
 * takes its slot, so the slot holder on a day comes from `operational`, not from the archive.
 */
export const GOES_SATELLITES: readonly GoesSatelliteEntry[] = [
    satellite(16, 'east', '2017-02-28', '2025-04-07', { from: '2017-12-18', to: '2025-04-07' }),
    satellite(17, 'west', '2018-08-28', '2023-01-10', { from: '2019-02-12', to: '2023-01-04' }),
    satellite(18, 'west', '2022-05-11', null, { from: '2023-01-04', to: null }),
    satellite(19, 'east', '2024-10-10', null, { from: '2025-04-07', to: null }),
];

const DAY = 86_400_000;
const within = (timeMs: number, from: string, to: string | null, toInclusive: boolean) =>
    timeMs >= dayToMs(from) && (to === null || timeMs < dayToMs(to) + (toInclusive ? DAY : 0));

/** Satellites with imagery on the UTC day holding `timeMs`, newest first. */
export function goesSatellitesOn(timeMs: number): GoesSatelliteEntry[] {
    return GOES_SATELLITES.filter((s) => within(timeMs, s.archiveStart!, s.archiveEnd, true)).sort(
        (a, b) => b.number - a.number,
    );
}

/**
 * The satellite in `slot` at `timeMs`: the operational one, else (during a checkout before any
 * satellite held the slot) the newest one in that slot with imagery. Null when none has imagery.
 */
export function goesSatelliteFor(slot: 'east' | 'west', timeMs: number): GoesSatelliteEntry | null {
    const covering = goesSatellitesOn(timeMs).filter((s) => s.slot === slot);
    return (
        covering.find((s) => within(timeMs, s.operational.from, s.operational.to, false)) ??
        covering[0] ??
        null
    );
}
