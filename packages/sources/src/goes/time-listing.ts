import { normalizeFrames } from '@edgewarn/web-utils/time';
import type { TimeListing } from '@edgewarn/web-utils/time';
import type { GoesBand, GoesSector } from '@edgewarn/web-utils/goes';
import { GOES_SATELLITE } from './config.ts';
import { listScans, timestampToDate } from './listing.ts';
import type { GoesFrame, GoesListingOptions } from './listing.ts';

/** Never list more hours than this in one call: a CONUS band lists 12 scans an hour, a mesoscale 60. */
export const GOES_MAX_LISTING_HOURS = 48;

/** One band of one sector as a time listing: frame ids are the scan starts. */
export function goesTimeListing(
    sector: GoesSector,
    band: GoesBand,
    opts: GoesListingOptions = {},
): TimeListing<GoesFrame> {
    return {
        source: `goes:${opts.satellite ?? GOES_SATELLITE}:${sector.id}:${band.id}`,
        async list(range, o = {}) {
            if (!(range.endMs >= range.startMs)) throw new RangeError('Time range ends before it starts');
            if (range.endMs - range.startMs > GOES_MAX_LISTING_HOURS * 3_600_000) {
                throw new RangeError(`GOES listing spans more than ${GOES_MAX_LISTING_HOURS} hours`);
            }
            const scans = await listScans(sector, band, new Date(range.startMs), new Date(range.endMs), {
                ...opts,
                signal: o.signal ?? opts.signal,
            });
            return normalizeFrames(
                scans.map((f) => ({
                    id: f.timestamp,
                    timeMs: timestampToDate(f.timestamp).getTime(),
                    item: f,
                })),
            );
        },
    };
}
