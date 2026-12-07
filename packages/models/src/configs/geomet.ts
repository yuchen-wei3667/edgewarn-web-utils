/**
 * GEM fields Open-Meteo's copy does not carry, read from ECCC GeoMet's WCS (`sources/geomet.ts`). Each GEM dataset
 * adds these fields, their cadence and the component aliases below, which name a GeoMet coverage per component; any
 * component without one stays on the Open-Meteo copy. Not a model, so it sits outside `datasets/`.
 *
 * Every coverage id and its unit were checked against live GetCoverage responses (2026-12-06, 12 UTC runs): GeoMet
 * returns SI units (K, Pa, kg/m2, kg/m2/s, m, s-1, Pa/s, J/kg), which are the canonical selector units, so no alias needs
 * a transform. Listed in GetCapabilities but refused or ill-scaled on request, so left out: RDPS SFC-LI, ShowalterIndex,
 * WindGust and DewPoint on pressure levels ("Layer not available"), Humidex (offset by 2 x 273.15), SeaWaterTemp (no
 * valid times), and StormRelativeHelicity and the surface heat fluxes (layer and sign not documented). GeoMet keeps
 * about a day of runs; an older run reads as missing.
 */
import {
    defineField,
    type ComponentAlias,
    type ModelDataSource,
    type ModelFieldConfig,
    type StepRange,
} from './types.ts';
import { K_TO_C, prs, sfc } from './fields/selectors.ts';
import { afterAnalysis } from './omCoverage.ts';
import { HRRR_DPT_2M, HRRR_TMP_SFC } from './fields/surface.ts';
import {
    HRRR_LFTX,
    HRRR_MLCAPE,
    HRRR_MLCIN,
    HRRR_MUCAPE,
    HRRR_MUCIN,
    HRRR_SBCAPE,
    HRRR_SBCIN,
} from './fields/severe.ts';
import { APCP_6H, APCP_TOTAL, HRRR_APCP_1H, HRRR_PRATE } from './fields/precip.ts';
import { HRRR_ABSV_500MB } from './fields/pressure.ts';
import { HRRR_WEASD } from './fields/winter.ts';
import { RRFS_NA_EXTRA_FIELDS } from './fields/rrfsNaExtras.ts';

/** The RRFS extras are exported as one list; the same definitions are shared, never copied. */
const rrfs = (id: string): ModelFieldConfig => {
    const field = RRFS_NA_EXTRA_FIELDS.find((f) => f.id === id);
    if (!field) throw new Error(`No RRFS field ${id}`);
    return field;
};
const RRFS_LCL = rrfs('RRFS_LCL');
const RRFS_EL = rrfs('RRFS_EL');
const RRFS_HPBL = rrfs('RRFS_HPBL');

export const GEM_SHEAR_0_6500M = defineField({
    id: 'GEM_SHEAR_0_6500M',
    label: '0-6.5 km Bulk Shear',
    pane: 'severe',
    kind: 'scalar',
    units: 'm/s',
    quantity: 'speed',
    inputs: [sfc('VWSH', '0-6500 m above ground')],
    colormap: { name: 'RAP_Wind_ML' },
});

export const GEM_KINDEX = defineField({
    id: 'GEM_KINDEX',
    label: 'K Index',
    pane: 'severe',
    kind: 'scalar',
    units: '°C',
    inputs: [sfc('KX', 'entire atmosphere')],
    colormap: { name: 'RAP_CAPE', range: [20, 45] },
});

export const GEM_TOTALS = defineField({
    id: 'GEM_TOTALS',
    label: 'Total Totals Index',
    pane: 'severe',
    kind: 'scalar',
    units: '°C',
    inputs: [sfc('TOTALX', 'entire atmosphere')],
    colormap: { name: 'RAP_CAPE', range: [40, 65] },
});

export const GEM_SWEAT = defineField({
    id: 'GEM_SWEAT',
    label: 'SWEAT Index',
    pane: 'severe',
    kind: 'scalar',
    units: 'index',
    inputs: [sfc('SWEAT', 'entire atmosphere')],
    colormap: { name: 'RAP_CAPE', range: [150, 600] },
});

export const GEM_WINDCHILL = defineField({
    id: 'GEM_WINDCHILL',
    label: 'Wind Chill',
    pane: 'surface',
    kind: 'scalar',
    units: '°C',
    quantity: 'temperature',
    inputs: [sfc('WCF', '2 m above ground', { transform: K_TO_C })],
    colormap: { name: 'RAP_Temperature_LL', toStored: K_TO_C },
});

export const GEM_THICK_1000_500 = defineField({
    id: 'GEM_THICK_1000_500',
    label: '1000-500 mb Thickness',
    pane: '500',
    kind: 'scalar',
    units: 'dam',
    inputs: [prs('THICK', '1000-500 mb', { transform: { scale: 0.1 } })],
    colormap: { name: 'HRRR_Height', range: [500, 590] },
});

/** Omega, Pa/s: negative is rising air. */
const omega = <const Mb extends 850 | 700 | 500>(mb: Mb) =>
    defineField({
        id: `GEM_OMEGA_${mb}MB`,
        label: `${mb} mb Vertical Velocity (omega)`,
        pane: `${mb}`,
        kind: 'scalar',
        units: 'Pa/s',
        inputs: [prs('VVEL', `${mb} mb`)],
        colormap: { name: 'Model_Advection', range: [-3, 3] },
    });
export const GEM_OMEGA_FIELDS = [omega(850), omega(700), omega(500)];

/** Fields RDPS and GDPS both take from GeoMet. */
const RDPS_GDPS_FIELDS = [
    HRRR_DPT_2M,
    GEM_WINDCHILL,
    HRRR_SBCAPE,
    HRRR_SBCIN,
    HRRR_MLCAPE,
    HRRR_MLCIN,
    HRRR_MUCAPE,
    HRRR_MUCIN,
    GEM_KINDEX,
    GEM_TOTALS,
    RRFS_LCL,
    RRFS_EL,
    RRFS_HPBL,
    HRRR_PRATE,
    HRRR_APCP_1H,
    APCP_6H,
    APCP_TOTAL,
    HRRR_ABSV_500MB,
    GEM_THICK_1000_500,
    ...GEM_OMEGA_FIELDS,
];
export const GEOMET_RDPS_FIELDS = [...RDPS_GDPS_FIELDS, GEM_SHEAR_0_6500M, GEM_SWEAT];
export const GEOMET_GDPS_FIELDS = RDPS_GDPS_FIELDS;
export const GEOMET_HRDPS_FIELDS = [
    HRRR_DPT_2M,
    HRRR_TMP_SFC,
    HRRR_LFTX,
    GEM_SHEAR_0_6500M,
    GEM_SWEAT,
    RRFS_HPBL,
    HRRR_WEASD,
    APCP_TOTAL,
    HRRR_ABSV_500MB,
    GEM_THICK_1000_500,
    ...GEM_OMEGA_FIELDS,
];

type FieldSteps = Record<string, readonly StepRange[]>;

/** No rate or accumulation exists at the analysis; they start one step in. */
const NO_ANALYSIS: ReadonlySet<string> = new Set([HRRR_PRATE.id, HRRR_APCP_1H.id, APCP_TOTAL.id]);

/** RDPS (hourly): everything follows the run, but the rate and accumulations start an hour in and 6 h totals every 6 h. */
export const geometRdpsSteps = (steps: readonly StepRange[]): FieldSteps => ({
    ...Object.fromEntries([...NO_ANALYSIS].map((id) => [id, afterAnalysis(steps)])),
    [APCP_6H.id]: [{ from: 360, to: steps[steps.length - 1].to, every: 360 }],
});

/** GDPS on GeoMet is 3-hourly throughout; the hourly total exists only while the run is hourly (to 84 h). */
export const geometGdpsSteps = (lastMinutes: number): FieldSteps => ({
    ...Object.fromEntries(
        GEOMET_GDPS_FIELDS.map((f) => [
            f.id,
            [{ from: NO_ANALYSIS.has(f.id) ? 180 : 0, to: lastMinutes, every: 180 }],
        ]),
    ),
    [HRRR_APCP_1H.id]: [{ from: 180, to: 84 * 60, every: 180 }],
    [APCP_6H.id]: [{ from: 360, to: lastMinutes, every: 360 }],
});

export const geometHrdpsSteps = (steps: readonly StepRange[]): FieldSteps => ({
    [APCP_TOTAL.id]: afterAnalysis(steps),
});

const GEOMET: ModelDataSource = { kind: 'geomet' };
const coverage = (id: string): ComponentAlias => ({ variable: id, level: '', source: GEOMET });
const aliases = (table: Readonly<Record<string, string>>): Readonly<Record<string, ComponentAlias>> =>
    Object.fromEntries(Object.entries(table).map(([key, id]) => [key, coverage(id)]));

/** Coverages that RDPS and GDPS name alike, after the model's prefix. `{h}` is a window's length in hours. */
const RDPS_GDPS_COVERAGES = {
    'DPT|2 m above ground': 'DewPoint_2m',
    'CAPE|surface': 'CAPE',
    'CIN|surface': 'CIN',
    'CAPE|90-0 mb above ground': 'ML-CAPE',
    'CIN|90-0 mb above ground': 'ML-CIN',
    'CAPE|255-0 mb above ground': 'MU-CAPE',
    'CIN|255-0 mb above ground': 'MU-CIN',
    'PRATE|surface': 'PrecipRate',
    'APCP|surface@window': 'Precip-Accum{h}h',
    'APCP|surface@total': 'Precip-Accum',
    'ABSV|500 mb': 'AbsoluteVorticity_500mb',
    'HPBL|surface': 'PlanetaryBoundaryLayerHeight',
    'HGT|level of adiabatic condensation from sfc': 'SFC-LCL-HGT',
    'HGT|equilibrium level': 'SFC-EL-HGT',
    'KX|entire atmosphere': 'KIndex',
    'TOTALX|entire atmosphere': 'TotalTotalsIndex',
    'THICK|1000-500 mb': 'Thickness_1000to500mb',
    'WCF|2 m above ground': 'WindChill',
    'VVEL|850 mb': 'VerticalVelocity_850mb',
    'VVEL|700 mb': 'VerticalVelocity_700mb',
    'VVEL|500 mb': 'VerticalVelocity_500mb',
};

const prefixed = (prefix: string, table: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(table).map(([key, id]) => [key, `${prefix}${id}`]));

export const GEOMET_RDPS_COMPONENTS = aliases({
    ...prefixed('RDPS_10km_', RDPS_GDPS_COVERAGES),
    'VWSH|0-6500 m above ground': 'RDPS_10km_VerticalWindShear_0to6500m',
    'SWEAT|entire atmosphere': 'RDPS_10km_SWEATIndex',
});

export const GEOMET_GDPS_COMPONENTS = aliases(prefixed('GDPS_15km_', RDPS_GDPS_COVERAGES));

const HRDPS = 'HRDPS.CONTINENTAL';
/** HRDPS's hourly precipitation stays on Open-Meteo (`APCP|surface`); only the run total comes from GeoMet. */
export const GEOMET_HRDPS_COMPONENTS = aliases({
    'DPT|2 m above ground': `${HRDPS}_TD`,
    'TMP|surface': `${HRDPS}_SKINT`,
    'LFTX|500-1000 mb': `${HRDPS}.CONV_SFC-LI.500`,
    'APCP|surface@total': `${HRDPS}_PR`,
    'ABSV|500 mb': `${HRDPS}.PRES_QQ.500`,
    'HPBL|surface': `${HRDPS}_HPBL`,
    'WEASD|surface': `${HRDPS}_SDWE`,
    'THICK|1000-500 mb': `${HRDPS}_DZ`,
    'VWSH|0-6500 m above ground': `${HRDPS}.CONV_VWSH.650`,
    'SWEAT|entire atmosphere': `${HRDPS}.CONV_SWEAT`,
    'VVEL|850 mb': `${HRDPS}.PRES_WP.850`,
    'VVEL|700 mb': `${HRDPS}.PRES_WP.700`,
    'VVEL|500 mb': `${HRDPS}.PRES_WP.500`,
});
