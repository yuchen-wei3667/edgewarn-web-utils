import { auditPacking } from '../../../../internal/audited.ts';
import type { PackedField, ValueSink } from '../../grib2.ts';

/** GRIB2 data representation template 5.4: IEEE floating point, big-endian, one value per point. */
export const IEEE_TEMPLATE = 4;

/**
 * Packing decoder for template 5.4 (`registerPacking`). ECCC GeoMet's WCS writes it. The values are stored as they are,
 * so section 5 parses to the identity constants and `base` and `step` carry only the caller's transform; `nbits` is
 * the float width octet 12 names (32 or 64, 0 for the 128-bit precision no producer uses).
 */
function decodeIeeeFieldImpl(field: PackedField, sink: ValueSink): void {
    const { s7, nValues, nbits, base, step } = field;
    if (nbits !== 32 && nbits !== 64)
        throw new Error(`IEEE precision octet ${field.s5[11]} not supported (1 or 2)`);
    const size = nbits / 8;
    if (s7.length < nValues * size)
        throw new Error(
            `IEEE data section holds ${Math.floor(s7.length / size)} values, the message declares ${nValues}`,
        );
    const view = new DataView(s7.buffer, s7.byteOffset, s7.byteLength);
    if (size === 4) for (let i = 0; i < nValues; i++) sink.value(base + view.getFloat32(i * 4) * step);
    else for (let i = 0; i < nValues; i++) sink.value(base + view.getFloat64(i * 8) * step);
}

export const decodeIeeeField = /* @__PURE__ */ auditPacking(decodeIeeeFieldImpl);
