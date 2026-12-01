import { dailyTimeListing } from '@edgewarn/web-utils/time';
import type { TimeListing } from '@edgewarn/web-utils/time';
import { listArchiveDay, listLevel3Day, timestampToMs } from './listing.ts';
import type { ArchiveObject, Level3Object, NexradListingOptions } from './listing.ts';

const volumeTime = (o: { timestamp: string }) => {
    const ms = timestampToMs(o.timestamp);
    return Number.isFinite(ms) ? ms : null;
};

/** Level II volumes of one site as a time listing: frame ids are the object keys. */
export function nexradArchiveTimeListing(
    site: string,
    opts: NexradListingOptions = {},
): TimeListing<ArchiveObject> {
    return dailyTimeListing<ArchiveObject>({
        source: `nexrad-l2:${site}`,
        listDay: (day, o) => listArchiveDay(site, day, { ...opts, signal: o.signal ?? opts.signal }),
        timeOf: volumeTime,
        idOf: (o) => o.key,
    });
}

/** Volumes Level III has published for one site as a time listing: frame ids are the volume starts. */
export function nexradLevel3TimeListing(
    site: string,
    opts: NexradListingOptions = {},
): TimeListing<Level3Object> {
    return dailyTimeListing<Level3Object>({
        source: `nexrad-l3:${site}`,
        listDay: (day, o) => listLevel3Day(site, day, { ...opts, signal: o.signal ?? opts.signal }),
        timeOf: volumeTime,
        idOf: (o) => o.timestamp,
    });
}
