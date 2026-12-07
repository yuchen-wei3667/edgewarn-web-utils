import {
    CCSDS_TEMPLATE,
    JPEG2000_TEMPLATE,
    decodeCcsdsField,
    decodeIeeeField,
    decodeJpeg2000Field,
    IEEE_TEMPLATE,
    parseEcmwfIndex,
    registerPacking,
} from '@edgewarn/web-utils/grib2';
import { componentSource } from '../catalog.ts';
import type { ModelDataSource, ModelSelector } from '../configs/types.ts';
import type { ModelDataset } from '../datasets.ts';
import { grib2IndexAdapter, makeGrib2IndexAdapter } from './grib2Index.ts';
import type { SourceAdapter } from './types.ts';

export interface LoadSourceOptions {
    /**
     * Loader of the adapter for an `om` source. The Open-Meteo reader is GPL-2.0, so it never ships in this
     * package: the host passes its own. Without it an `om` source throws.
     */
    om?: () => Promise<SourceAdapter>;
}

/** The ECMWF adapter: the JSON `.index` dialect, and the CCSDS packing (5.42) its open-data objects use. */
let ecmwfAdapter: SourceAdapter | undefined;

/**
 * The adapter for a dataset's source. A source loads on demand, so a host pays for a reader (the NetCDF one, the
 * CCSDS decoder) only when a model that needs it is used. Packing addons register with the decoder here, as a
 * dataset needs them. An unknown kind or dialect is a bug in the config, not a request for wgrib2: it throws.
 */
export async function loadSourceAdapter(
    source: ModelDataSource,
    options: LoadSourceOptions = {},
): Promise<SourceAdapter> {
    switch (source.kind) {
        case 'om':
            if (!options.om) throw new Error('An om source needs the host to pass an `om` adapter loader');
            return options.om();
        case 'netcdf':
            return (await import('../netcdf/gridReader.ts')).netcdfGridAdapter;
        case 'grib2-index':
            if (source.jpeg2000) registerPacking(JPEG2000_TEMPLATE, decodeJpeg2000Field);
            switch (source.dialect) {
                case 'wgrib2':
                    return grib2IndexAdapter;
                case 'ecmwf':
                    registerPacking(CCSDS_TEMPLATE, decodeCcsdsField);
                    return (ecmwfAdapter ??= makeGrib2IndexAdapter(parseEcmwfIndex));
                default:
                    throw new Error(`No inventory dialect "${source.dialect as string}"`);
            }
        case 'geomet':
            registerPacking(IEEE_TEMPLATE, decodeIeeeField);
            return (await import('./geomet.ts')).geometAdapter;
        default:
            throw new Error(`No source adapter for source kind "${(source as { kind: string }).kind}"`);
    }
}

/** Level grids an adapter returns for one selector: one, or one per component of a `sum-window`. */
const levelsOf = (sel: ModelSelector) => (sel.timing === 'sum-window' ? (sel.sumCount ?? 1) : 1);

/**
 * The adapter for a whole dataset: its source's, or, when a component alias names another source (GEM's GeoMet
 * fields beside the Open-Meteo copy), one that hands each input to its source's adapter and puts the levels back in
 * selector order. Every adapter samples onto the declared grid, so a recipe may mix inputs from both.
 */
export async function loadDatasetAdapter(
    dataset: ModelDataset,
    options: LoadSourceOptions = {},
): Promise<SourceAdapter> {
    if (!Object.values(dataset.components ?? {}).some((alias) => alias.source))
        return loadSourceAdapter(dataset.source, options);
    const adapters = new Map<string, Promise<SourceAdapter>>();
    const adapterFor = (source: ModelDataSource) => {
        const key = JSON.stringify(source);
        let adapter = adapters.get(key);
        if (!adapter) {
            adapter = loadSourceAdapter(source, options);
            adapter.catch(() => adapters.delete(key));
            adapters.set(key, adapter);
        }
        return adapter;
    };
    return {
        async readInputs(req, ctx) {
            const sources = req.selectors.map((sel) => componentSource(req.dataset, sel));
            const keys = sources.map((source) => JSON.stringify(source));
            const groups = [...new Set(keys)];
            if (groups.length === 1) return (await adapterFor(sources[0])).readInputs(req, ctx);
            const results = await Promise.all(
                groups.map(async (key) => {
                    const adapter = await adapterFor(sources[keys.indexOf(key)]);
                    return adapter.readInputs(
                        { ...req, selectors: req.selectors.filter((_, k) => keys[k] === key) },
                        ctx,
                    );
                }),
            );
            const taken = groups.map(() => 0);
            const levels = req.selectors.flatMap((sel, k) => {
                const g = groups.indexOf(keys[k]);
                const n = levelsOf(sel);
                taken[g] += n;
                return results[g].levels.slice(taken[g] - n, taken[g]);
            });
            const own = groups.indexOf(JSON.stringify(req.dataset.source));
            return {
                grid: own >= 0 ? results[own].grid : req.dataset.grid,
                levels,
                reads: results.flatMap((r) => r.reads),
                fetched: results.reduce((sum, r) => sum + r.fetched, 0),
            };
        },
    };
}
