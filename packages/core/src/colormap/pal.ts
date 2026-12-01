import type { Colormap, ColormapThreshold } from './types.ts';

/**
 * GRLevelX colour tables (`.pal`), the format radar users trade: one `Key: value` per line, `;` or `#`
 * comments. `Color:` starts a gradient at a value, toward the next entry's colour or toward a second
 * colour given on the same line; `SolidColor:` paints a flat band up to the next value; the `4` forms
 * (`Color4:`, `SolidColor4:`) carry alpha. Below the first entry is transparent, and the last colour holds
 * above the last entry. `Scale:` and `Offset:` take a data value to the table's units
 * (`table = data * scale + offset`), as for a velocity table in knots read from m/s data.
 */

export type Rgba = [number, number, number, number];

export interface PalEntry {
    /** In the table's units. */
    value: number;
    color: Rgba;
    /** The colour a gradient reaches at the next entry, when the line gives one. */
    endColor: Rgba | null;
    /** A flat band (`SolidColor`), not a gradient. */
    solid: boolean;
}

export interface PalTable {
    product: string | null;
    units: string | null;
    /** Legend step, table units. */
    step: number | null;
    scale: number;
    offset: number;
    /** Entries in ascending order of value. */
    entries: PalEntry[];
    /** Colour for range-folded gates (`RF:`). */
    rangeFolded: Rgba | null;
    /** Keys the parser does not use, as written (lower-cased key). */
    extra: Record<string, string>;
}

const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v)));

function numbers(text: string): number[] {
    return text
        .trim()
        .split(/[\s,]+/)
        .filter(Boolean)
        .map(Number);
}

/** Parses a `.pal` file. Lines it cannot read are skipped; a table with no colours throws. */
export function parsePal(text: string): PalTable {
    const table: PalTable = {
        product: null,
        units: null,
        step: null,
        scale: 1,
        offset: 0,
        entries: [],
        rangeFolded: null,
        extra: {},
    };
    for (const raw of text.split(/\r\n|\r|\n/)) {
        const line = raw.replace(/[;#].*$/, '').trim();
        const m = /^([A-Za-z0-9]+)\s*:\s*(.*)$/.exec(line);
        if (!m) continue;
        const key = m[1].toLowerCase();
        const rest = m[2].trim();
        if (key === 'product') table.product = rest || null;
        else if (key === 'units') table.units = rest || null;
        else if (key === 'step' || key === 'scale' || key === 'offset') {
            const v = Number(rest.split(/\s+/)[0]);
            if (!Number.isFinite(v)) continue;
            if (key === 'step') table.step = v;
            else if (key === 'scale') table.scale = v === 0 ? 1 : v;
            else table.offset = v;
        } else if (key === 'rf') {
            const n = numbers(rest);
            if (n.length >= 3 && n.slice(0, 3).every(Number.isFinite))
                table.rangeFolded = [
                    clampByte(n[0]),
                    clampByte(n[1]),
                    clampByte(n[2]),
                    n.length >= 4 ? clampByte(n[3]) : 255,
                ];
        } else if (key === 'color' || key === 'color4' || key === 'solidcolor' || key === 'solidcolor4') {
            const withAlpha = key.endsWith('4');
            const per = withAlpha ? 4 : 3;
            const n = numbers(rest);
            if (n.length < 1 + per || !n.slice(0, 1 + per).every(Number.isFinite)) continue;
            const rgba = (k: number): Rgba => [
                clampByte(n[k]),
                clampByte(n[k + 1]),
                clampByte(n[k + 2]),
                withAlpha ? clampByte(n[k + 3]) : 255,
            ];
            const solid = key.startsWith('solid');
            const hasEnd =
                !solid && n.length >= 1 + 2 * per && n.slice(1 + per, 1 + 2 * per).every(Number.isFinite);
            table.entries.push({
                value: n[0],
                color: rgba(1),
                endColor: hasEnd ? rgba(1 + per) : null,
                solid,
            });
        } else table.extra[key] = rest;
    }
    if (table.entries.length === 0) throw new Error('Colour table has no Color or SolidColor lines');
    // Stable: entries at the same value keep the file's order.
    table.entries = table.entries
        .map((e, k) => [e, k] as const)
        .sort((a, b) => a[0].value - b[0].value || a[1] - b[1])
        .map(([e]) => e);
    return table;
}

/** A data value in the table's units. */
export const palTableValue = (table: PalTable, dataValue: number): number =>
    dataValue * table.scale + table.offset;

/**
 * The colour of a value in the table's units, or null below the first entry (transparent). Gradients
 * blend each channel, alpha included.
 */
export function palColorAt(table: PalTable, value: number): Rgba | null {
    const es = table.entries;
    if (!Number.isFinite(value) || value < es[0].value) return null;
    let k = 0;
    while (k + 1 < es.length && es[k + 1].value <= value) k++;
    const e = es[k];
    const next = es[k + 1];
    if (!next || e.solid) return e.endColor ?? e.color;
    const end = e.endColor ?? next.color;
    const t = (value - e.value) / (next.value - e.value || 1);
    return [0, 1, 2, 3].map((c) => clampByte(e.color[c] + (end[c] - e.color[c]) * t)) as Rgba;
}

export interface PalColormapOptions {
    name?: string;
    description?: string;
    type?: string;
    /** Thresholds in data units (undoing `Scale` and `Offset`), for colouring raw data. Default true. */
    dataUnits?: boolean;
}

/**
 * The table as a {@link Colormap} for `mapValueToRgba` and the colormap textures. A colormap blends
 * between every pair of thresholds, so solid bands and colour jumps become pairs of thresholds a hair
 * apart, and a transparent threshold just below the first entry keeps lower values clear.
 */
export function palToColormap(table: PalTable, opts: PalColormapOptions = {}): Colormap {
    const toData = (v: number) => ((opts.dataUnits ?? true) ? (v - table.offset) / table.scale : v);
    const es = table.entries;
    const span = es[es.length - 1].value - es[0].value || 1;
    const eps = span * 1e-6;
    const stops: { value: number; rgba: Rgba }[] = [];
    const push = (value: number, rgba: Rgba) => stops.push({ value, rgba });
    push(es[0].value - eps, [es[0].color[0], es[0].color[1], es[0].color[2], 0]);
    for (let k = 0; k < es.length; k++) {
        const e = es[k];
        const next = es[k + 1];
        push(e.value, e.color);
        if (!next) {
            if (e.endColor) push(e.value + eps, e.endColor);
            continue;
        }
        if (next.value === e.value) continue;
        const end = e.solid ? (e.endColor ?? e.color) : (e.endColor ?? next.color);
        // Hold the band's end colour until just before the next entry, where its own colour starts.
        const differs = end.some((c, i) => c !== next.color[i]);
        if (e.solid || differs) push(next.value - eps, end);
    }
    const thresholds: ColormapThreshold[] = stops.map((s) => ({
        value: toData(s.value),
        rgb: [s.rgba[0], s.rgba[1], s.rgba[2]],
        alpha: s.rgba[3],
    }));
    const lo = thresholds[0].value;
    const hi = thresholds[thresholds.length - 1].value;
    return {
        name: opts.name ?? table.product ?? 'pal',
        description: opts.description ?? (table.product ? `${table.product} colour table` : 'Colour table'),
        type: opts.type ?? table.product ?? 'pal',
        units: table.units ?? '',
        interpolate: true,
        interpolateAlpha: true,
        range: [Math.min(lo, hi), Math.max(lo, hi)],
        thresholds,
    };
}
