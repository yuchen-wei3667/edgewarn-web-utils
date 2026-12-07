# @edgewarn/web-utils: decoders

Portable ESM weather byte decoders for Node, browsers and workers. No runtime
code dependencies, decoder network clients, caches,
workers, scheduling or rendering. Node 22.18+ and native Web Streams,
`DecompressionStream`, `AbortSignal`, `DOMException` and typed arrays are required.

```ts
import { EdgeWARNDecoder } from '@edgewarn/web-utils';

const decoder = new EdgeWARNDecoder({ memoryLimitBytes: 64 * 1024 * 1024 });
const field = await decoder.decode(messageBytes, {
  format: 'grib2', mode: 'model', output: 'half',
});
```

The root exports only `EdgeWARNDecoder`, `DecodeBudgetExceededError` and types.
`decode` always returns a promise; calls on the same instance cannot overlap.
Separate instances have independent, additive limits. Input is bytes, a byte
stream (MRMS or NEXRAD II), or a GOES `ByteSource`; URLs are never accepted.

## GRIB2

All GRIB2 APIs, inventory parsers and codecs use `@edgewarn/web-utils/grib2`.

```ts
import {
  decodeGrib2, parseIdx, parseEcmwfIndex,
  registerPacking, JPEG2000_TEMPLATE, decodeJpeg2000Field,
  CCSDS_TEMPLATE, decodeCcsdsField, IEEE_TEMPLATE, decodeIeeeField,
} from '@edgewarn/web-utils/grib2';

// Optional codecs require explicit registration, once per JS realm.
registerPacking(JPEG2000_TEMPLATE, decodeJpeg2000Field);
registerPacking(CCSDS_TEMPLATE, decodeCcsdsField);
registerPacking(IEEE_TEMPLATE, decodeIeeeField);

const half = decodeGrib2(messageBytes, { mode: 'model', output: 'half' });
const coarse = decodeGrib2(messageBytes, {
  mode: 'model', output: 'levels', levels: [1, 2], factors: [1, 2, 3],
  reducer: 'mean', transform: { offset: -273.15 },
});
await decodeGrib2(body, { mode: 'mrms', sink, signal });
```

Model decoding is synchronous, with half-float bits in `Uint16Array`, NaNs,
bitmaps, scan direction, alternating rows, affine transforms and mean/max/mode
reduction. Only requested levels are allocated. Supported grids are Lambert,
regular/rotated lat/lon, polar stereographic and Mercator within the supported
subsets. Built-in packings are 0, 2 and 3. Optional 40 supports the
single-tile, single-component reversible JPEG 2000 profile; optional 42
supports the unsigned, unrestricted CCSDS profile; optional 4 reads 32- and
64-bit IEEE values (ECCC GeoMet). Other profiles throw. Lat/lon grids also
accept the WGS 84 ellipsoid (shape 5) as its mean sphere.
`readGrib2Grid`, `decodeGrib2ToHalf` and `decodeGrib2ToLevels` retain their original
contracts. Registration overwrites a previous decoder for that template.

MRMS accepts a `ReadableStream<Uint8Array>`, plain or gzip, supporting simple and
PNG packing (0/41). `sink.begin(grid)` and `sink.row(y, packedRow)` can be async;
return `'stop'` for early cancellation. The row is reused: copy it during the
callback if retaining it. Sink backpressure, aborts and errors stop consumption.
The result reports `grid`, `rowsRead`, `bytesRead`, and `stopped`. Packed integer
rows need the grid's scale metadata to obtain physical values.

`parseIdx(text)` and `parseEcmwfIndex(text)` return ordered `IdxEntry` rows with
variable, level, forecast, extra qualifiers, optional member and byte ranges.
`end` is **inclusive**; the final wgrib2 end is `null`. Shared wgrib2 offsets use
the next distinct offset. ECMWF lengths determine end directly. Parsing is
permissive: callers must validate safe ranges before making network reads.
Inventory strings/objects are outside the decoder instance's buffer allowance.

`packedOf(value, { R, E, D })` returns the packed integer that stands for a
physical value under simple packing, `Y = (R + X * 2^E) / 10^D`, or `null` when the
value is not representable. `physicalOf(x, { R, E, D })` is the inverse.

The single GRIB2 entry point has no registration side effects and permits unused
codec elimination, and does not ship separate addon chunks. The root dynamically loads only the selected format.

## NEXRAD

`@edgewarn/web-utils/nexrad` exports incremental `NexradDecoder`, `MessageDecoder`,
`Bzip2Decoder`, `sample`, `materialize`, VCP readers, `CutAssembler`, azimuth lookup
and Level III radial/TVS readers. The pure helpers around them live here too:
the moment and station tables (`NEXRAD_SITES`), `ChunkSequence`, the S/D elevation
assembly (`buildElevations`, `ElevationAssembler`, `pickElevation`, `groupTilts`), beam
and gate geometry (`beamHeightMeters`, `slantRangeOf`, `locateGate`, `radarQuad`) and
vertical sampling from sweeps (`buildSweeps`, `polarColumn`, `polarProfile`, `cropField`).
`ElevationAssembler` is built on `CutAssembler`: it chooses which cuts to assemble for
each requested elevation and moment. Bucket listings, volume timelines, Level III reads
and the prefix store are in `@edgewarn/web-utils/nexrad/feed`.

```ts
await decoder.decode(archiveBody, {
  format: 'nexrad', level: 2,
  onRadial(radial) { /* consume borrowed moments synchronously */ },
  maxCompressedRecordBytes: 8 * 1024 * 1024,
  maxDecodedRecordBytes: 16 * 1024 * 1024,
  signal,
});
const radial = await decoder.decode(productBytes, {
  format: 'nexrad', level: 3, product: 'radial', moment: 'REF',
});
const tvs = await decoder.decode(productBytes, {
  format: 'nexrad', level: 3, product: 'tvs',
});
```

Level II supports modern `AR2V0006` Archive-II with BZip2 records, CRC validation,
Message 31, Message 5 VCP metadata and existing cut assembly. Push ordered bytes,
then call `finish()` to validate completion. Radials/moments borrow buffers until
the callback returns; copy `raw` or call `materialize` to retain samples. Missing
samples are NaN and range-folded samples are negative infinity. Historical
encodings, randomized BZip2 and segmented Message 31 remain unsupported. Record
limits and `workspaceBytes` retain their meanings; a record bound is not a total
heap bound. The root streams radials without aggregating a volume.

Level III supports the original digital-radial product codes and NTV/TVS subset,
including compression, scaling, station/scan metadata and azimuth lookup. Invalid
radial products throw; invalid TVS products return `null`, whereas a valid TVS
product with no detections returns an empty detections array. Listing and volume
selection are in `/nexrad/feed`.

## GOES ABI

`@edgewarn/web-utils/goes` exports `AbiFile`, `BytesSource`, byte-source and ABI
contracts, `Hdf5File` (with `Hdf5FormatError`), `InflateError` and the pure ABI
tables: sectors, bands, products, RGB composite recipes, level-of-detail helpers and
the geostationary projection (`pyramidFromWire`, `lonLatToPixel`, `pixelToLonLat`,
`lonLatToScan`, `scanToLonLat`, `zenithDeg`). Bucket listings, HTTP sources, caches
and tile planning are in `@edgewarn/web-utils/goes/feed`.

```ts
import { AbiFile, BytesSource } from '@edgewarn/web-utils/goes';
const file = await AbiFile.open(new BytesSource(fileBytes), signal);
const image = await file.read({ rows: [0, 500], cols: [0, 500], stride: 2, signal });
```

The original NetCDF-4/HDF5 subset includes v2/v3 superblocks, compact/dense links
and attributes, contiguous/compact/chunked data and shuffle/deflate. Checksums
are not verified. Unsupported filters/layouts throw. Output is north-first raw
unsigned codes plus scale, offset, fill, axes and projection metadata. Read
windows are half-open; stride, reusable output, JS/native inflate, request batch
limits and concurrency retain their existing contracts. `readRows` streams
borrowed rows in order from caller-supplied range iterators. `bandRange`,
`gridInfo`, `prepare`, metadata readers and `release` remain available.

Metadata uses a native Map per file, lasting as long as that `AbiFile`. To apply an expiry policy, inject a Map subclass:

```ts
await AbiFile.open(source, signal, {
  createMetadataCache: <V>() => new ExpiringMap<string, V>(),
});
```

Promise sharing and eviction on rejection are preserved. HTTP range sources,
read-ahead caches, fetch binding and `streamAbi` live in `/goes/feed`. A
`ByteSource` owns its returned buffers/caches and must honor cancellation signals.

`Hdf5File` is the one HDF5 reader. Besides the ABI primitives it reads float32
datasets: `dataset(address)` returns dims, type, layout and filters, and
`floats(dataset, index?)` returns a whole 1-D or 2-D field, or one level (a 2-D
slab) of a 3-D one. It locates only the chunks that hold the slab, fetches
neighbouring chunks in one request, and reads through a `ByteSource`, so a
range-reading source gives remote NetCDF-4 files without downloading them. Reads
past the end of the file must come back short, as HTTP range reads do.

## Memory and failure contracts

The constructor snapshots a positive safe integer `memoryLimitBytes`. The
instance reserves decoder-managed backing stores **before allocation**, including
output, row buffers, level accumulators and codec workspace. Shared buffers are
counted once, reused buffers remain reserved, and temporary storage is released
when no longer needed. Output transfers to the caller when decoding completes;
retained results from earlier calls do not count against later operations.

Caller input, caller-supplied output, ByteSource buffers/caches, JavaScript
objects/strings, module constants, VM overhead, and opaque native decompressor
allocations are outside this allowance. The shared GOES inflater table workspace
is charged once per operation. This is not a browser/process heap cap. Device,
worker, GPU, download and application cache budgets stay with the caller.

Exceeding the allowance throws `DecodeBudgetExceededError` with `limitBytes`,
`usedBytes` and `requestedBytes`. No resolution changes or truncation happen to
fit a budget. Readers are cancelled, operation reservations are cleared, and the
instance can be reused after failure. Already delivered rows/radials are partial
results: discard them after failure. Low-level format APIs retain their unlimited
compatibility behavior and decoder-local bounds. Custom registered packings work
through those APIs; the budgeted instance refuses unaudited implementations.

See the implementation notes for validation and pending browser release gates.
No external adoption or publication is included.
