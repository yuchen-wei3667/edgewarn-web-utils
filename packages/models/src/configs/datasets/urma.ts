import { defineDataset, pad } from '../types.ts';
import { ALL_HOURS, RRFS_LEVELS, URMA_BUCKET } from '../shared.ts';
import { HRRR_DPT_2M, HRRR_TCDC, HRRR_TMP_2M, HRRR_VIS } from '../fields/surface.ts';
import { NBM_CEIL, NBM_GUST_10M, NBM_WIND_10M } from '../nbmRegion.ts';

/**
 * NOAA Unrestricted Mesoscale Analysis, 2.5 km CONUS on the NDFD grid: one analysis an hour, the best estimate
 * of the surface weather a few hours after it happened. Each hour is a single object (`2dvaranl`) with no
 * forecast steps. The bucket keeps `.idx` files from 10 UTC on 2024-04-17; older hours cannot be indexed and
 * are left out of the archive. Viewer-only.
 */
const object = {
    serves: ['sfc'] as const,
    url: ({ date, cycle }: { date: string; cycle: number }) =>
        `urma2p5.${date}/urma2p5.t${pad(cycle, 2)}z.2dvaranl_ndfd.grb2_wexp`,
};

export const urma = defineDataset({
    id: 'urma',
    label: 'URMA 2.5 km',
    shortLabel: 'URMA',
    docs: { runs: 'Every hour', length: 'Analysis only' },
    about: { provider: 'NOAA', category: 'analysis' },
    access: { corsVerifiedOn: '2026-12-01', archiveStart: '2024-04-17' },
    source: { kind: 'grib2-index', dialect: 'wgrib2' },
    surfaces: ['viewer'],
    bucket: URMA_BUCKET,
    objects: { anl: object },
    gate: ['anl'],
    products: [{ id: 'mean', label: 'Analysis' }],
    cycles: ALL_HOURS,
    time: { stepMinutes: 60, idxUnit: 'hour', firstStep: 0, fileIndex: { kind: 'forecast-hour' } },
    runs: [{ steps: [{ from: 0, to: 0, every: 60 }] }],
    grid: {
        projection: 'lambert',
        nx: 2345,
        ny: 1597,
        lat1: 19.228976,
        lon1: 233.723448,
        lov: 265,
        latin1: 25,
        latin2: 25,
        dx: 2539.703,
        dy: 2539.703,
        scanMode: 0x40,
        radiusM: 6371200,
    },
    levelTargetsKm: [3, 6, 9],
    // Cloud cover uses the long level name.
    idx: { levels: [RRFS_LEVELS[0]] },
    defaultField: HRRR_TMP_2M,
    isobars: null,
    // Winds are analysed as speed and direction (earth-relative), as in the NBM.
    fields: [HRRR_TMP_2M, HRRR_DPT_2M, NBM_WIND_10M, NBM_GUST_10M, HRRR_VIS, NBM_CEIL, HRRR_TCDC],
});
