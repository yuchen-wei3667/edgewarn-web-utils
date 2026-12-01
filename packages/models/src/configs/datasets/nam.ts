import { defineDataset, pad } from '../types.ts';
import { NAM_BUCKET, RRFS_LEVELS } from '../shared.ts';
import {
    HRRR_DPT_2M,
    HRRR_GUST_SFC,
    HRRR_MSLP,
    HRRR_RH_2M,
    HRRR_THETAE_2M,
    HRRR_TCDC,
    HRRR_TMP_2M,
    HRRR_TMP_SFC,
    HRRR_VIS,
    HRRR_WIND_10M,
} from '../fields/surface.ts';
import { HRRR_ABSV_500MB, PRESSURE_LEVEL_FIELDS, pressureFields } from '../fields/pressure.ts';
import {
    HRRR_BLI,
    HRRR_CAPE_03KM,
    HRRR_FRZLVL,
    HRRR_LFTX,
    HRRR_MLCAPE,
    HRRR_MLCIN,
    HRRR_MUCAPE,
    HRRR_MUCIN,
    HRRR_REFC,
    HRRR_SBCAPE,
    HRRR_SBCIN,
    HRRR_SHEAR_06KM,
    HRRR_SRH_01KM,
    HRRR_SRH_03KM,
    HRRR_STORM_MOTION,
} from '../fields/severe.ts';
import { HRRR_ASNOW_TOTAL, HRRR_SNOD, HRRR_WEASD } from '../fields/winter.ts';
import { APCP_6H, APCP_TOTAL, HRRR_APCP_1H, HRRR_PRATE, HRRR_PTYPE, HRRR_PWAT } from '../fields/precip.ts';
import {
    HRRR_EHI_01KM,
    HRRR_EHI_03KM,
    HRRR_STP_FIXED,
    PRESSURE_LEVEL_DIAGNOSTICS,
    STORM_RELATIVE_DIAGNOSTICS,
} from '../fields/diagnostics.ts';

/** NAM publishes relative humidity on pressure levels but no dewpoint, so those fields are left out. */
const NO_DEWPOINT = Object.values(PRESSURE_LEVEL_FIELDS).map((level) => level.dpt);

/**
 * NOAA North American Mesoscale model, 12 km CONUS (grid 218). One `.idx`-indexed object per forecast hour
 * holds the surface and the pressure-level fields: hourly to 36 hours, then every 3 hours to 84. The last run
 * on the bucket is 06 UTC on 2026-11-03, so the model is read from its archive only.
 */
const object = {
    serves: ['sfc', 'prs'] as const,
    url: ({ date, cycle, step }: { date: string; cycle: number; step: number }) =>
        `nam.${date}/nam.t${pad(cycle, 2)}z.awphys${pad(step, 2)}.tm00.grib2`,
};

export const nam = defineDataset({
    id: 'nam',
    label: 'NAM 12 km',
    shortLabel: 'NAM',
    docs: { runs: 'Every 6 hours', length: '84 hours' },
    about: { provider: 'NOAA', category: 'regional' },
    access: { corsVerifiedOn: '2026-12-01', archiveStart: '2021-09-16', archiveEnd: '2026-11-03' },
    source: { kind: 'grib2-index', dialect: 'wgrib2' },
    surfaces: ['viewer'],
    bucket: NAM_BUCKET,
    objects: { pgrb: object },
    gate: ['pgrb'],
    products: [{ id: 'mean', label: 'Deterministic' }],
    cycles: [0, 6, 12, 18],
    time: { stepMinutes: 60, idxUnit: 'hour', firstStep: 0, fileIndex: { kind: 'forecast-hour' } },
    runs: [
        {
            steps: [
                { from: 0, to: 36 * 60, every: 60 },
                { from: 39 * 60, to: 84 * 60, every: 180 },
            ],
        },
    ],
    grid: {
        projection: 'lambert',
        nx: 614,
        ny: 428,
        lat1: 12.19,
        lon1: 226.541,
        lov: 265,
        latin1: 25,
        latin2: 25,
        dx: 12191,
        dy: 12191,
        scanMode: 0x40,
        radiusM: 6371229,
    },
    levelTargetsKm: [12, 24, 36],
    // NAM's own sea-level pressure is the Eta reduction (MSLET); its cloud and reflectivity totals use the long level name.
    idx: { variables: { MSLMA: 'MSLET' }, levels: [RRFS_LEVELS[0]] },
    defaultField: HRRR_TMP_2M,
    isobars: { field: HRRR_MSLP },
    fields: [
        HRRR_TMP_2M,
        HRRR_DPT_2M,
        HRRR_RH_2M,
        HRRR_TMP_SFC,
        HRRR_THETAE_2M,
        HRRR_MSLP,
        HRRR_WIND_10M,
        HRRR_GUST_SFC,
        HRRR_VIS,
        HRRR_TCDC,
        ...pressureFields(NO_DEWPOINT),
        HRRR_ABSV_500MB,
        HRRR_REFC,
        HRRR_SBCAPE,
        HRRR_SBCIN,
        HRRR_SRH_03KM,
        HRRR_SHEAR_06KM,
        HRRR_LFTX,
        HRRR_BLI,
        HRRR_FRZLVL,
        HRRR_SNOD,
        HRRR_WEASD,
        HRRR_PTYPE,
        HRRR_PWAT,
        APCP_TOTAL,
    ],
    // A run total (0-N h) is published only through 12 h; after that the buckets restart every 12 hours.
    fieldSteps: { APCP_TOTAL: [{ from: 60, to: 12 * 60, every: 60 }] },
    // Not in the grid 218 files (measured f00-f84): mixed- and most-unstable parcels, 0-3 km CAPE, 0-1 km helicity,
    // storm motion, snowfall, precipitation rate and one-hour buckets (NAM's are 3, 6 and 12 hours long).
    notOffered: [
        ...PRESSURE_LEVEL_DIAGNOSTICS,
        ...STORM_RELATIVE_DIAGNOSTICS,
        HRRR_STP_FIXED,
        HRRR_EHI_01KM,
        HRRR_EHI_03KM,
        APCP_6H,
        HRRR_MLCAPE,
        HRRR_MLCIN,
        HRRR_MUCAPE,
        HRRR_MUCIN,
        HRRR_CAPE_03KM,
        HRRR_SRH_01KM,
        HRRR_STORM_MOTION,
        HRRR_ASNOW_TOTAL,
        HRRR_APCP_1H,
        HRRR_PRATE,
    ],
});
