import type { DataSourceEntry } from '@edgewarn/web-utils/net';
import { NEXRAD_ARCHIVE_URL, NEXRAD_CHUNKS_URL, NEXRAD_LEVEL3_URL } from './config.ts';

const MIN = 60_000;
const ATTRIBUTION = 'NOAA NEXRAD via Unidata and the AWS Open Data Registry';

/**
 * NEXRAD on Unidata's public buckets. Level II volumes go back to 1991 (volumes before the 2008
 * build use message type 1, which the Level II decoder does not read yet); the chunk bucket is a
 * live ring with no history; Level III starts in 2020, but the super-resolution products the feed
 * reads (`N0B`, `N0G`... and the `N3B` index) start in early 2022, so `listLevel3Day` finds nothing on
 * older days and those volumes come from Level II.
 */
export const NEXRAD_SOURCES: readonly DataSourceEntry[] = [
    {
        id: 'nexrad-l2',
        label: 'NEXRAD Level II',
        kind: 'radar',
        provider: 'NOAA NWS',
        origin: NEXRAD_ARCHIVE_URL,
        history: true,
        archiveStart: '1991-06-05',
        archiveEnd: null,
        corsVerifiedOn: '2026-12-01',
        listing: 'daily',
        cadenceMs: 5 * MIN,
        latencyMs: 7 * MIN,
        attribution: ATTRIBUTION,
    },
    {
        id: 'nexrad-l2-chunks',
        label: 'NEXRAD Level II (live chunks)',
        kind: 'radar',
        provider: 'NOAA NWS',
        origin: NEXRAD_CHUNKS_URL,
        history: false,
        archiveStart: null,
        archiveEnd: null,
        corsVerifiedOn: '2026-12-01',
        listing: 'ring',
        cadenceMs: 5 * MIN,
        latencyMs: MIN,
        attribution: ATTRIBUTION,
    },
    {
        id: 'nexrad-l3',
        label: 'NEXRAD Level III',
        kind: 'radar',
        provider: 'NOAA NWS',
        origin: NEXRAD_LEVEL3_URL,
        history: true,
        archiveStart: '2020-03-30',
        archiveEnd: null,
        corsVerifiedOn: '2026-12-01',
        listing: 'daily',
        cadenceMs: 5 * MIN,
        latencyMs: 3 * MIN,
        attribution: ATTRIBUTION,
    },
];
