/**
 * One surface observation, whichever archive it came from (ISD, IEM ASOS), in one set of units:
 * °C, knots, metres, hPa and millimetres. Anything the report lacks is null.
 */

export type SkyCover = 'CLR' | 'FEW' | 'SCT' | 'BKN' | 'OVC' | 'VV';

export interface CloudLayer {
    cover: SkyCover;
    /** Base above ground, metres; null for clear sky or an unknown base. */
    baseM: number | null;
}

export interface SurfaceOb {
    /** Station id as the archive names it (an 11-digit ISD id, an ICAO or FAA id). */
    station: string;
    /** Observation time, epoch ms (UTC). */
    timeMs: number;
    lat: number | null;
    lon: number | null;
    elevationM: number | null;
    /** `METAR`, `SPECI`, `SYNOP` or the archive's own code. */
    reportType: string | null;
    tempC: number | null;
    dewpointC: number | null;
    /** Direction the wind blows from, degrees; null when calm, variable or missing. */
    windDirDeg: number | null;
    windSpeedKt: number | null;
    gustKt: number | null;
    visibilityM: number | null;
    /** Lowest broken, overcast or vertical-visibility base, metres. */
    ceilingM: number | null;
    /** Largest cover reported; `CLR` when the sky was reported clear. */
    skyCover: SkyCover | null;
    clouds: CloudLayer[];
    /** Sea-level pressure, hPa. */
    mslpHpa: number | null;
    /** Altimeter setting, hPa. */
    altimeterHpa: number | null;
    /** Precipitation over the past hour, mm (a trace is 0). */
    precip1hMm: number | null;
    /** Present weather as METAR codes (`-TSRA BR`), or null. */
    weather: string | null;
    /** The report's METAR or SPECI text when the archive keeps it. */
    metar: string | null;
}

export const KT_PER_MS = 1 / 0.514444;
export const M_PER_FT = 0.3048;
export const M_PER_MI = 1609.344;
export const HPA_PER_INHG = 33.8638866667;
export const MM_PER_IN = 25.4;

const COVER_RANK: Record<SkyCover, number> = { CLR: 0, FEW: 1, SCT: 2, BKN: 3, OVC: 4, VV: 5 };

/** Largest cover of a set of layers, or null for none. */
export function maxSkyCover(layers: readonly CloudLayer[]): SkyCover | null {
    let best: SkyCover | null = null;
    for (const l of layers) if (best === null || COVER_RANK[l.cover] > COVER_RANK[best]) best = l.cover;
    return best;
}

/** Lowest base among broken, overcast and vertical-visibility layers. */
export function ceilingOf(layers: readonly CloudLayer[]): number | null {
    let low: number | null = null;
    for (const l of layers)
        if ((l.cover === 'BKN' || l.cover === 'OVC' || l.cover === 'VV') && l.baseM !== null)
            low = low === null ? l.baseM : Math.min(low, l.baseM);
    return low;
}

const WEATHER =
    /^(?:[-+]|VC)?(?:MI|PR|BC|DR|BL|SH|TS|FZ)?(?:DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PY|PO|SQ|FC|SS|DS)*$/;
/** A descriptor with nothing to describe; `TS` alone, `VCSH` and `VCTS` are still weather. */
const DESCRIPTOR_ONLY = /^[-+]?(?:MI|PR|BC|DR|BL|SH|FZ)?$|^VC$/;

/**
 * Present-weather groups of a METAR or SPECI body (`-TSRA BR`), or null when it reports none. Remarks
 * and runway visual ranges are skipped; a lone `TS` counts.
 */
export function metarWeather(metar: string): string | null {
    const body = metar.split(/\sRMK\s/)[0];
    const tokens = body.split(/\s+/);
    const start = tokens.findIndex((t) => /^\d{6}Z$/.test(t));
    const groups: string[] = [];
    for (const t of tokens.slice(start < 0 ? 0 : start + 1)) {
        if (/^\d{2,3}\/\d{2,3}$|^M?\d{2}\/M?\d{0,2}$|^[AQ]\d{4}$/.test(t)) break; // temperature or pressure
        if (!t || DESCRIPTOR_ONLY.test(t) || !WEATHER.test(t)) continue;
        groups.push(t);
    }
    return groups.length ? groups.join(' ') : null;
}
