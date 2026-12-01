import { barbSymbol } from './barb.ts';
import type { BarbSymbol } from './barb.ts';

/**
 * Station plots for a surface map: what each part of the station model says (temperature upper left,
 * dewpoint lower left, coded sea-level pressure upper right, visibility and present weather to the
 * left, sky cover in the circle, the wind as a barb), the barb's geometry, and thinning so plots do not
 * overlap. Lengths are in the caller's units (pixels, viewBox units), with y growing downward; the host
 * draws the result however it likes.
 */

/**
 * The parts of an observation a plot uses. A surface observation from `/net` (`SurfaceOb`) has these
 * fields under these names, so it can be passed as it is.
 */
export interface StationPlotObs {
    station: string;
    tempC: number | null;
    dewpointC: number | null;
    /** Direction the wind blows from, degrees; null when calm, variable or missing. */
    windDirDeg: number | null;
    windSpeedKt: number | null;
    gustKt: number | null;
    visibilityM: number | null;
    skyCover: 'CLR' | 'FEW' | 'SCT' | 'BKN' | 'OVC' | 'VV' | null;
    mslpHpa: number | null;
    /** METAR present-weather groups (`-TSRA BR`). */
    weather: string | null;
}

/** Where a text sits around the sky circle. */
export type StationPlotSlot = 'upperLeft' | 'lowerLeft' | 'upperRight' | 'lowerRight' | 'farLeft' | 'below';

/**
 * Offsets of each slot from the station, in sky-circle radii, and how the text anchors there (`end`
 * means the text ends at the point, as SVG's `text-anchor`). Vertical offsets are to the text's middle.
 */
export const STATION_PLOT_SLOTS: Readonly<
    Record<
        StationPlotSlot,
        { readonly dx: number; readonly dy: number; readonly anchor: 'start' | 'middle' | 'end' }
    >
> = {
    upperLeft: { dx: -1.6, dy: -1.4, anchor: 'end' },
    lowerLeft: { dx: -1.6, dy: 1.4, anchor: 'end' },
    upperRight: { dx: 1.6, dy: -1.4, anchor: 'start' },
    lowerRight: { dx: 1.6, dy: 1.4, anchor: 'start' },
    /** Visibility, left of the present-weather symbol. */
    farLeft: { dx: -4.2, dy: 0, anchor: 'end' },
    below: { dx: 0, dy: 2.8, anchor: 'middle' },
};

/** The present-weather symbol's centre, in sky-circle radii from the station. */
export const STATION_PLOT_WEATHER_OFFSET = { dx: -2.6, dy: 0 } as const;

export interface StationPlotText {
    slot: StationPlotSlot;
    /** Which value it shows. */
    field: 'temperature' | 'dewpoint' | 'pressure' | 'visibility' | 'gust' | 'station';
    text: string;
}

export interface StationPlotModel {
    station: string;
    /**
     * Sky cover in eighths for the circle's fill: 0 clear, 2 few, 4 scattered, 6 broken, 8 overcast, 9
     * sky obscured (WMO code figure N); null when not reported (draw the missing-cover symbol).
     */
    skyOktas: number | null;
    /** The wind: null when missing, `calm` when calm (draw a second circle). */
    wind: { dirDeg: number; symbol: BarbSymbol } | 'calm' | null;
    /** WMO present-weather code (ww, 0 to 99) for a weather-symbol font, or null for nothing to plot. */
    weatherCode: number | null;
    texts: StationPlotText[];
}

export interface StationPlotOptions {
    /** Temperatures in °F (the U.S. convention) or °C. Default `F`. */
    tempUnit?: 'F' | 'C';
    /** Plot visibility only below this many statute miles. Default 10. */
    maxVisibilityMi?: number;
    /** Show the gust (`G35`) at the lower right. Default true. */
    gust?: boolean;
    /** Show the station id below the circle. Default false. */
    stationId?: boolean;
}

const M_PER_MI = 1609.344;
const MS_PER_KT = 0.514444;
const OKTAS: Record<NonNullable<StationPlotObs['skyCover']>, number> = {
    CLR: 0,
    FEW: 2,
    SCT: 4,
    BKN: 6,
    OVC: 8,
    VV: 9,
};

/** Sea-level pressure as plotted: tenths of a hectopascal, last three digits (`1013.2` is `132`). */
export function codedPressure(hpa: number): string {
    return String(Math.round(hpa * 10) % 1000).padStart(3, '0');
}

const FRACTIONS: [number, string][] = [
    [1 / 16, '1/16'],
    [1 / 8, '1/8'],
    [3 / 16, '3/16'],
    [1 / 4, '1/4'],
    [5 / 16, '5/16'],
    [3 / 8, '3/8'],
    [1 / 2, '1/2'],
    [5 / 8, '5/8'],
    [3 / 4, '3/4'],
    [7 / 8, '7/8'],
];

/** Visibility in statute miles as METARs write it: `1/4`, `1 1/2`, `3`, `10`. */
export function visibilityText(metres: number): string {
    const mi = metres / M_PER_MI;
    if (mi < 0.03) return '0';
    if (mi < 1) {
        let best = FRACTIONS[0];
        for (const f of FRACTIONS) if (Math.abs(f[0] - mi) < Math.abs(best[0] - mi)) best = f;
        return Math.abs(1 - mi) < Math.abs(best[0] - mi) ? '1' : best[1];
    }
    if (mi < 3) {
        const quarters = Math.round(mi * 4);
        const whole = Math.floor(quarters / 4);
        const rest = quarters % 4;
        return rest === 0 ? String(whole) : `${whole} ${rest === 2 ? '1/2' : `${rest}/4`}`;
    }
    return String(Math.round(mi));
}

/** One METAR weather group's WMO ww code, or null for none. */
function groupCode(group: string): number | null {
    const m =
        /^([-+]|VC)?(MI|PR|BC|DR|BL|SH|TS|FZ)?((?:DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PY|PO|SQ|FC|SS|DS)*)$/.exec(
            group,
        );
    if (!m) return null;
    const [, intensity = '', descriptor = '', phenomena] = m;
    const groups: string[] = phenomena.match(/../g) ?? [];
    const has = (p: string) => groups.includes(p);
    const heavy = intensity === '+';
    const light = intensity === '-';
    const pick = (l: number, mod: number, h: number) => (heavy ? h : light ? l : mod);
    if (intensity === 'VC') {
        if (descriptor === 'TS') return 17;
        if (descriptor === 'SH') return 16;
        if (has('FG')) return 40;
        if (has('PO')) return 8;
        if (has('SS') || has('DS')) return 31;
        return null;
    }
    if (descriptor === 'TS') {
        if (has('GR') || has('GS')) return heavy ? 99 : 96;
        if (phenomena) return heavy ? 97 : 95;
        return 17;
    }
    if (has('FC')) return 19;
    if (has('SQ')) return 18;
    if (descriptor === 'FZ') {
        if (has('RA')) return light ? 66 : 67;
        if (has('DZ')) return light ? 56 : 57;
        if (has('FG')) return 49;
    }
    if (descriptor === 'SH') {
        if (has('GR')) return light ? 89 : 90;
        if (has('GS') || has('PL')) return light ? 87 : 88;
        if (has('RA') && has('SN')) return light ? 83 : 84;
        if (has('SN')) return light ? 85 : 86;
        if (has('RA')) return pick(80, 81, 82);
        return 80;
    }
    // Blowing and drifting are lifted by the wind, not falling: they read before precipitation.
    if (descriptor === 'BL' || descriptor === 'DR') {
        if (has('SN')) return descriptor === 'DR' ? 36 : heavy ? 39 : 38;
        if (has('SA') || has('DU')) return 7;
    }
    if (has('RA') && has('SN')) return light ? 68 : 69;
    if (has('SN')) return pick(71, 73, 75);
    if (has('PL') || has('GS')) return 79;
    if (has('GR')) return 90;
    if (has('SG')) return 77;
    if (has('IC')) return 76;
    if (has('RA') && has('DZ')) return light ? 58 : 59;
    if (has('RA')) return pick(61, 63, 65);
    if (has('DZ')) return pick(51, 53, 55);
    if (has('UP')) return 60;
    if (has('SS') || has('DS')) return heavy ? 34 : 31;
    if (has('FG')) return descriptor === 'MI' ? 11 : descriptor === 'BC' || descriptor === 'PR' ? 41 : 45;
    if (has('PO')) return 8;
    if (has('BR')) return 10;
    if (has('SA') || has('DU')) return 6;
    if (has('HZ')) return 5;
    if (has('FU') || has('VA')) return 4;
    return null;
}

/**
 * The WMO present-weather code to plot for METAR weather groups (`-TSRA BR` is 95): the most
 * significant group wins, which in the ww table is the highest code. Null when nothing maps.
 */
export function presentWeatherCode(weather: string | null | undefined): number | null {
    let best: number | null = null;
    for (const g of (weather ?? '').trim().split(/\s+/)) {
        const c = g ? groupCode(g) : null;
        if (c !== null && (best === null || c > best)) best = c;
    }
    return best;
}

const fmtTemp = (c: number, unit: 'F' | 'C') => String(Math.round(unit === 'F' ? (c * 9) / 5 + 32 : c));

/** What a station plot shows for one observation. */
export function stationPlotModel(obs: StationPlotObs, opts: StationPlotOptions = {}): StationPlotModel {
    const unit = opts.tempUnit ?? 'F';
    const texts: StationPlotText[] = [];
    if (obs.tempC !== null && Number.isFinite(obs.tempC))
        texts.push({ slot: 'upperLeft', field: 'temperature', text: fmtTemp(obs.tempC, unit) });
    if (obs.dewpointC !== null && Number.isFinite(obs.dewpointC))
        texts.push({ slot: 'lowerLeft', field: 'dewpoint', text: fmtTemp(obs.dewpointC, unit) });
    if (obs.mslpHpa !== null && Number.isFinite(obs.mslpHpa))
        texts.push({ slot: 'upperRight', field: 'pressure', text: codedPressure(obs.mslpHpa) });
    if (
        obs.visibilityM !== null &&
        Number.isFinite(obs.visibilityM) &&
        // 10 statute miles is often stored as 16093 m: allow for the rounding.
        obs.visibilityM / M_PER_MI < (opts.maxVisibilityMi ?? 10) - 0.01
    )
        texts.push({ slot: 'farLeft', field: 'visibility', text: visibilityText(obs.visibilityM) });
    if ((opts.gust ?? true) && obs.gustKt !== null && obs.gustKt > 0)
        texts.push({ slot: 'lowerRight', field: 'gust', text: `G${Math.round(obs.gustKt)}` });
    if (opts.stationId) texts.push({ slot: 'below', field: 'station', text: obs.station });

    let wind: StationPlotModel['wind'] = null;
    if (obs.windSpeedKt !== null && Number.isFinite(obs.windSpeedKt)) {
        const symbol = barbSymbol(obs.windSpeedKt * MS_PER_KT);
        if (symbol.calm) wind = 'calm';
        else if (obs.windDirDeg !== null && Number.isFinite(obs.windDirDeg))
            wind = { dirDeg: ((obs.windDirDeg % 360) + 360) % 360, symbol };
    }
    return {
        station: obs.station,
        skyOktas: obs.skyCover ? OKTAS[obs.skyCover] : null,
        wind,
        weatherCode: presentWeatherCode(obs.weather),
        texts,
    };
}

export interface BarbGeometryOptions {
    /** Radius of the sky circle: the staff starts at its edge. Default 6. */
    radius?: number;
    /** Staff length from the circle's edge. Default 30. */
    length?: number;
    /** Length of a full barb and a pennant's reach. Default 12. */
    featherLength?: number;
    /** Distance between barbs along the staff. Default 5. */
    spacing?: number;
    /** Barbs on the left of the staff, as in the southern hemisphere. Default false. */
    southern?: boolean;
}

type Seg = [number, number, number, number];

/** Line segments and filled triangles of a wind barb centred on the station (x right, y down). */
export interface BarbGeometry {
    staff: Seg;
    /** Full and half barbs. */
    feathers: Seg[];
    /** Pennants, each three corners. */
    pennants: [number, number][][];
}

/**
 * A barb's geometry: the staff points toward where the wind comes from, and the barbs sit at its outer
 * end, pennants outermost, on the side of low pressure (the right of the staff looking out from the
 * station, in the northern hemisphere).
 */
export function barbGeometry(
    dirDeg: number,
    symbol: BarbSymbol,
    opts: BarbGeometryOptions = {},
): BarbGeometry {
    const radius = opts.radius ?? 6;
    const length = opts.length ?? 30;
    const feather = opts.featherLength ?? 12;
    const spacing = opts.spacing ?? 5;
    const th = (dirDeg * Math.PI) / 180;
    const dx = Math.sin(th);
    const dy = -Math.cos(th);
    const side = opts.southern ? -1 : 1;
    const rx = -dy * side;
    const ry = dx * side;
    const at = (d: number): [number, number] => [dx * d, dy * d];
    const [x0, y0] = at(radius);
    const tip = radius + length;
    const [x1, y1] = at(tip);
    // Barbs lean outward, 60 degrees off the staff.
    const ox = Math.sin(Math.PI / 3) * rx + Math.cos(Math.PI / 3) * dx;
    const oy = Math.sin(Math.PI / 3) * ry + Math.cos(Math.PI / 3) * dy;
    const feathers: Seg[] = [];
    const pennants: [number, number][][] = [];
    let d = tip;
    for (let k = 0; k < symbol.pennants; k++) {
        const [px, py] = at(d);
        const [bx, by] = at(d - spacing);
        pennants.push([
            [px, py],
            [bx + rx * feather, by + ry * feather],
            [bx, by],
        ]);
        d -= spacing * 1.4;
    }
    for (let k = 0; k < symbol.full; k++) {
        const [px, py] = at(d);
        feathers.push([px, py, px + ox * feather, py + oy * feather]);
        d -= spacing;
    }
    if (symbol.half) {
        // A lone half barb sits one step in from the tip so it is not read as a full one.
        if (symbol.pennants === 0 && symbol.full === 0) d -= spacing;
        const [px, py] = at(d);
        feathers.push([px, py, px + (ox * feather) / 2, py + (oy * feather) / 2]);
    }
    return { staff: [x0, y0, x1, y1], feathers, pennants };
}

export interface PlotPlacement {
    /** Screen position. */
    x: number;
    y: number;
    /** Higher goes first. Default 0; ties keep the input order. */
    priority?: number;
}

/**
 * Which plots to draw so none overlaps another: two plots clash when they are less than `width` apart
 * across and `height` apart up and down (a station plot is wider than tall). Plots are taken by
 * priority, then in order. Returns the indices kept, in input order.
 */
export function thinStationPlots(
    placements: readonly PlotPlacement[],
    width: number,
    height: number = width,
): number[] {
    if (!(width > 0 && height > 0)) throw new RangeError('Plot size must be positive');
    const byPriority = placements
        .map((p, k) => k)
        .filter((k) => Number.isFinite(placements[k].x) && Number.isFinite(placements[k].y))
        .sort((a, b) => (placements[b].priority ?? 0) - (placements[a].priority ?? 0) || a - b);
    const cells = new Map<string, number[]>();
    const keep: number[] = [];
    for (const k of byPriority) {
        const { x, y } = placements[k];
        const ci = Math.floor(x / width);
        const cj = Math.floor(y / height);
        let clash = false;
        for (let i = ci - 1; i <= ci + 1 && !clash; i++)
            for (let j = cj - 1; j <= cj + 1 && !clash; j++)
                for (const o of cells.get(`${i},${j}`) ?? [])
                    if (Math.abs(placements[o].x - x) < width && Math.abs(placements[o].y - y) < height) {
                        clash = true;
                        break;
                    }
        if (clash) continue;
        const key = `${ci},${cj}`;
        const list = cells.get(key);
        if (list) list.push(k);
        else cells.set(key, [k]);
        keep.push(k);
    }
    return keep.sort((a, b) => a - b);
}
