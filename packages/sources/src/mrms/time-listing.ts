import { dailyTimeListing } from '@edgewarn/web-utils/time';
import type { TimeListing } from '@edgewarn/web-utils/time';
import { listDay, timestampToDate, utcDay } from './listing.ts';
import type { ListingOptions } from './listing.ts';

/** One MRMS product as a time listing: frame ids and items are the `YYYYMMDD-HHMMSS` timestamps. */
export function mrmsTimeListing(product: string, opts: ListingOptions = {}): TimeListing<string> {
    return dailyTimeListing({
        source: `mrms:${product}`,
        listDay: (day, o) => listDay(product, utcDay(day), { ...opts, signal: o.signal ?? opts.signal }),
        timeOf: (ts) => timestampToDate(ts).getTime(),
        idOf: (ts) => ts,
    });
}
