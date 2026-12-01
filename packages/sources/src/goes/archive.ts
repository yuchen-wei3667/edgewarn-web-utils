import { normalizeFrames, utcDaysInRange } from '@edgewarn/web-utils/time';
import type { TimeListing } from '@edgewarn/web-utils/time';
import type { GoesBand, GoesSector } from '@edgewarn/web-utils/goes';
import { GOES_ANY_SCAN_MODE, goesUrl, listScans, timestampToDate } from './listing.ts';
import type { GoesFrame, GoesListingOptions } from './listing.ts';
import { goesSatelliteFor } from './registry.ts';
import type { GoesSatelliteEntry } from './registry.ts';
import { GOES_MAX_LISTING_HOURS } from './time-listing.ts';

/** A scan from a satellite's archive: where its files live as well as what they are. */
export interface GoesArchiveFrame extends GoesFrame {
    /** File tag of the satellite (`G16`). */
    satellite: string;
    /** Bucket the frame's keys belong to. */
    baseUrl: string;
}

/** Listing options for one satellite's archive: its bucket and file tag, in any scan mode. */
export function goesArchiveOptions(
    satellite: GoesSatelliteEntry,
    opts: GoesListingOptions = {},
): GoesListingOptions {
    return { ...opts, baseUrl: satellite.origin, satellite: satellite.tag, scanMode: GOES_ANY_SCAN_MODE };
}

/** URL of a key of an archive frame. */
export const goesArchiveUrl = (frame: GoesArchiveFrame, key = frame.band.key): string =>
    goesUrl(key, frame.baseUrl);

/**
 * Scans of one band in `[from, to]` from the satellite holding `slot` on each UTC day of the range
 * (GOES-16 or 19 East, GOES-17 or 18 West), oldest first. Days before the slot had a satellite list nothing.
 */
export async function listGoesArchive(
    sector: GoesSector,
    band: GoesBand,
    slot: 'east' | 'west',
    from: Date,
    to: Date,
    opts: GoesListingOptions = {},
): Promise<GoesArchiveFrame[]> {
    const out: GoesArchiveFrame[] = [];
    for (const day of utcDaysInRange({ startMs: from.getTime(), endMs: to.getTime() })) {
        opts.signal?.throwIfAborted();
        const satellite = goesSatelliteFor(slot, day.getTime() + 12 * 3_600_000);
        if (!satellite) continue;
        const start = Math.max(from.getTime(), day.getTime());
        const end = Math.min(to.getTime(), day.getTime() + 86_400_000 - 1);
        const frames = await listScans(
            sector,
            band,
            new Date(start),
            new Date(end),
            goesArchiveOptions(satellite, opts),
        );
        for (const f of frames) out.push({ ...f, satellite: satellite.tag, baseUrl: satellite.origin });
    }
    return out;
}

/** {@link listGoesArchive} as a time listing, capped at `GOES_MAX_LISTING_HOURS` a call. */
export function goesArchiveTimeListing(
    sector: GoesSector,
    band: GoesBand,
    slot: 'east' | 'west',
    opts: GoesListingOptions = {},
): TimeListing<GoesArchiveFrame> {
    return {
        source: `goes-${slot}:${sector.id}:${band.id}`,
        async list(range, o = {}) {
            if (range.endMs - range.startMs > GOES_MAX_LISTING_HOURS * 3_600_000) {
                throw new RangeError(`GOES listing spans more than ${GOES_MAX_LISTING_HOURS} hours`);
            }
            const frames = await listGoesArchive(
                sector,
                band,
                slot,
                new Date(range.startMs),
                new Date(range.endMs),
                {
                    ...opts,
                    signal: o.signal ?? opts.signal,
                },
            );
            return normalizeFrames(
                frames.map((f) => ({
                    id: `${f.satellite}:${f.timestamp}`,
                    timeMs: timestampToDate(f.timestamp).getTime(),
                    item: f,
                })),
            );
        },
    };
}
