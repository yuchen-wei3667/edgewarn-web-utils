export type { Colormap, ColormapThreshold } from './types.ts';
export {
    mapValueToRgba,
    createColormapTextureData,
    findColormapByKey,
    normalizeColormapKey,
    isValidRgb,
} from './rgba.ts';
export { extractColormaps } from './bundle.ts';
export { colormapStops, getColormapTicks, thinColormapTicks, formatLegendValue, tickText } from './legend.ts';
export type { ColormapStop, ColormapTick } from './legend.ts';
export { parsePal, palTableValue, palColorAt, palToColormap } from './pal.ts';
export type { Rgba, PalEntry, PalTable, PalColormapOptions } from './pal.ts';
