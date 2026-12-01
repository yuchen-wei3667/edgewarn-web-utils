import type { DataSourceEntry } from '@edgewarn/web-utils/net';
import { MRMS_BUCKET_URL } from './listing.ts';

/** MRMS CONUS products on the AWS Open Data bucket, archived from October 2020. */
export const MRMS_SOURCE: DataSourceEntry = {
    id: 'mrms',
    label: 'MRMS (CONUS)',
    kind: 'mrms',
    provider: 'NOAA NSSL and NCEP',
    origin: MRMS_BUCKET_URL,
    history: true,
    archiveStart: '2020-10-14',
    archiveEnd: null,
    corsVerifiedOn: '2026-12-01',
    listing: 'daily',
    cadenceMs: 2 * 60_000,
    latencyMs: 2 * 60_000,
    attribution: 'NOAA Multi-Radar Multi-Sensor via the AWS Open Data Registry',
};
