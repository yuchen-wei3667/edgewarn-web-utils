# Changelog

All notable changes to `@edgewarn/web-utils` are documented in this file.
Versions are hand-bumped CalVer prereleases (`YYYY.MM.DD-alpha.N`); the
`-alpha.N` suffix is the only compatibility signal for consumers, and
releases are published from git tags (see the release section in
`README.md`).

## Unreleased

## 2026.12.22-alpha.0

- Add `/dealias`: `dealiasCut` dealiases a NEXRAD Level II velocity cut and `dealiasSweep` a plain velocity sweep, region based, one sweep at a time.
- `/nexrad` `Radial` gains `nyquistMps` from the radial constants block, and `CutField` gains the per-row `nyquistMps`.

## 2026.12.17-alpha.0

- `/models` keeps `.idx` inventories in the message cache, so a reload reads them without the network. The in-memory inventory cache is also bounded by size (`textBytes`, default 16 MB).
- `/models` looks up all cached ranges of a read at once, and reads GRIB2 ranges with `cache: 'no-store'` so parallel reads of one object no longer queue behind the browser HTTP cache.
- `/grib2` writes level 0 through native `Float16Array` where the platform has it; the decoded bits are unchanged.

## 2026.12.7-alpha.1

- Add `/models` field `PTYPE_PRATE`: precipitation rate packed with the model's type flags the way PTYPE radar packs reflectivity (value = type × 85 + rate). Snow, sleet and freezing rain draw as frozen, rain as rain; precipitation with no diagnosed type is not drawn. Offered on HRRR, HRRR-AK, HRRR sub-hourly, RAP, GFS, RRFS, RRFS-NA and RRFS sub-hourly (NAM publishes no PRATE). Its colormap entry `Precip_Type_Rate` must exist in the consumer's colormap bundle.
- `/models` gains `isPackedTypeField`, which tells consumers to sample a field nearest-cell and draw it as a fill only, and `describePtypeRate`, which gives a packed value's type and rate for readouts.
- `/mrms` `describePrecipTypeValue` takes the run names, for a consumer whose runs are not PrecipFlag's; the packing is shared through `precipTypeValue`.

## 2026.12.7-alpha.0

- GEM-RDPS, GEM-GDPS and GEM-HRDPS gain the fields Open-Meteo's copy lacks, read from ECCC GeoMet's WCS: 2 m dew point, surface/mixed-layer/most-unstable CAPE and CIN, K index, Total Totals, LCL and EL heights, boundary layer height, precipitation rate and accumulations, 500 mb absolute vorticity, 1000-500 mb thickness, omega at 850/700/500 mb and wind chill (RDPS and GDPS); 0-6.5 km shear and SWEAT (RDPS and HRDPS); skin temperature, lifted index and snow water equivalent (HRDPS). New fields `GEM_SHEAR_0_6500M`, `GEM_KINDEX`, `GEM_TOTALS`, `GEM_SWEAT`, `GEM_WINDCHILL`, `GEM_THICK_1000_500` and `GEM_OMEGA_{850,700,500}MB`. GDPS's GeoMet fields are 3-hourly. GeoMet keeps about a day of runs.
- `/models`: a component alias may name its own `source`, and a key may end in `@window`, `@total`, `@instant` or `@sum-window` when the spelling depends on the selector's timing (that key wins). `ModelDataSource` gains `{ kind: 'geomet' }`, for aliases only. `loadDatasetAdapter(dataset, { om })` routes each input to its source's adapter and merges the levels in selector order; `componentSource` says where one input is read; `geometCoverageUrl` builds a GetCoverage request. **Hosts should call `loadDatasetAdapter` instead of `loadSourceAdapter(dataset.source)`**, or GEM's GeoMet inputs reach the Open-Meteo reader.
- `/grib2`: optional packing 5.4 (IEEE floating point, 32- and 64-bit), `IEEE_TEMPLATE` and `decodeIeeeField`; lat/lon grids accept the WGS 84 ellipsoid (shape of the earth 5) as its mean sphere, 6 371 008.8 m.
- **Behaviour change:** `HRRR_SNOD` (snow depth) is stored and shown in centimetres, not metres.
- Add `/forecast`: `PointPerimeter` scores convective, lightning, flash flood, nuisance and initiation threat for one site per cycle, with the NWS floor, hysteresis, stale hold and Stage 6 verification records. `buildCycleContext` builds the shared per-cycle context, `validatePolicy` checks the `THRESHOLDS` values, and `f16round` / `F16_TABLE` read float16 fields.

## 2026.12.2-alpha.1

- Add composite reflectivity by precipitation type to `/mrms`: `PrecipTypeReflectivity` is a derived product built from reflectivity and the precipitation flag (`PRECIP_TYPE_INPUTS`); `fusePrecipTypeTile` packs each cell as type × `PRECIP_TYPE_SPAN` + dBZ, `describePrecipTypeValue` reads a packed value back, and `precipFlagStamps`, `mrmsSourceDir` and `mrmsInputDirs` name the files it reads. Derived rows take their grid from their reflectivity input and are live when every input is; listings reconcile by input directory. Its colormap entry is `MRMS_PrecipTypeReflectivity`, with the short label `PTYPE`.
- `/mrms` gains `mrmsValueText`, the words a cursor readout shows for a category or a packed precipitation-type value.
- Change `/mrms` merged azimuthal shear (0-2 km and 3-6 km) to the signed `AzShearDiverging` colormap: negative (anticyclonic) shear is now shown and only exact zero is hidden (`hideValues: [0]`). Both colormap names must exist in the consumer's colormap bundle.
- `/colormap`: `Colormap.segments` names the runs of a packed scale, legends label each run once and put segment ticks at their starts, and `tickText` gives the text a legend prints for a tick.
- `/net` CoCoRaHS: `getCoCoRaHSDateKey` takes the report day 12 hours behind the time (`COCORAHS_REPORT_DAY_LAG_MS`), since gauges read at 7 am local are filed under 12Z, and takes an optional `nowMs`. `fetchCoCoRaHSReports` falls back to the previous day while the requested one has fewer than `COCORAHS_MIN_REPORTS_FOR_DAY` reports, not only when it has none.
- `/net` METAR entries gain `cover`, `weather` and `slpHpa` from AWC.
- Add `ModelRunMemory` to `/models`: `findNewestRun` and `listRecentRuns` take an options object (`FindNewestRunOptions`, `ListRecentRunsOptions`; a number is still read as the lookback) with an optional run memory, so a consumer that remembers runs skips complete ones and seeds the search; `runKey` and `isRunComplete` name and test a remembered run. The package keeps no run memory of its own.
- `/models` run discovery asks `MODEL_RUN_DISCOVERY_WINDOW` cycles at once (one at a time for NetCDF models and models whose run listing spans several pages, which the range probe now notices), and `countPublishedSteps` takes `CountPublishedOptions`, probes files in parallel and searches by `probeSearch` with `MODEL_PROBE_FANOUT` positions a round.
- `/models` fetches can be cancelled and ranked: `readRanges` takes a `signal` and a `priority`; a shared read aborts its request once every reader has aborted and is then not cached, and waiting reads are served most urgent first. `SourceContext` gains `signal`, `priority` and `decodeLevel`, which lets a consumer share one decoded level between jobs.
- **Behaviour change:** `ModelMessageCache.put` no longer returns a promise. It fills the memory cache at once and writes to the store behind the caller, one write at a time; past `writeQueue` (default `MODEL_CACHE_WRITE_QUEUE`) waiting writes the least urgent is dropped and counted in `stats.droppedWrites`. Call `flush()` to wait for pending writes. The constructor takes `maxAgeMs`, and `configure` also sets the age a message keeps when a store hit is put back in memory.
- Add `buildLevelContours` to `/models`: a float16 level contoured to isobars with their Highs and Lows, or to plain lines at an interval. A High or Low must now stand out from the nearest pressure on its search square's edge (the lowest for a Low, the highest for a High), not from the edge's mean, so a dip between two lobes of a High is no longer a Low.
- `/models` tile cutting copies each interior row at once and visits only the halo columns.
- Datasets can name the model whose family they belong to (`familyOf`); `gfs-wave` and `gefs-wave` do, and `modelFamily` reads it. The registry rejects an unknown or self family and nested families. **Removed:** the internal `configs/families.ts` and its `WAVE_MODELS` list.
- `/nexrad`: `pickElevation` takes an `occurrence` to pick a SAILS repeat of a tilt, and `sameTilt` says whether two angles are one tilt. `parseLevel3Header` reads the product's generation time (`generatedMs`).
- **Behaviour change:** `/nexrad` `groupTilts` groups Level III products by the header's elevation number, not by angle, so a split cut's sweeps are one entry and ids match Level II elevation ids (`id` is the elevation number less one). Tilts and groups carry `startMs`, the cut's start.
- `/nexrad/feed` Level III jobs stamp each field with its cut's start: the lowest tilt's own scan time, and for higher tilts the generation time less `NEXRAD_LIMITS.level3ProductLagMs`. A job with `source.scan` reads that SAILS repeat's own N0 product. `listLevel3Day` takes a product (`NEXRAD_LIMITS.level3LowTiltProduct` lists every lowest-tilt scan), `listNexradVolumes` gives Level III volumes their SAILS `repeats` (`attachRepeats`), and `volumeAt` finds the volume a scan time falls in.

## 2026.12.2-alpha.0

- Add a GHCNh reader to `/net`: `fetchGhcnhYear`, `fetchGhcnhRange` (up to `GHCNH_MAX_YEARS`) and `fetchGhcnhStations` read NCEI's Global Historical Climatology Network hourly files from its public bucket; `parseGhcnhPsv` turns rows into `SurfaceOb` (knots, metres, failed quality codes dropped, weather from the METAR remark or the AU/MW groups) and `parseGhcnhStations` reads the station list. `OBS_SOURCES` gains `ghcnh`, checked for CORS.
- Add GOES Geostationary Lightning Mapper files: `readGlmFlashes` in `/goes` reads a GLM-L2-LCFA file's flashes (time, duration, energy, area, quality) and `glmFlashCounts` grids them; `Hdf5File.numbers` reads 1-D integer and float datasets. `/goes/feed` gains `listGlm`, `glmTimeListing`, `glmSatelliteFor` (the satellite with GLM in a slot on a date), `parseGlmKey`, `glmHourPrefix`, `glmUrl`, `GLM_ARCHIVE` and `GLM_SOURCE`.
- `decodeLevel3Radial` in `/nexrad` reads the TDWR radial products (180 reflectivity, 182 velocity, 186 long-range reflectivity) with their 150 m and 300 m bins; `TDWR_SITES` and `TDWR_SITE_BY_ID` list the 45 TDWRs with positions read from their own products. `decodeVadWindProfile` reads the VAD algorithm output of the NVW wind profile (u, v, w, direction, speed, RMS, divergence by altitude).
- Add `decodeIndexedPng` to `/nexrad`: the palette indices of 1 to 8-bit palette and 8-bit gray PNGs, for mosaics whose index is the value.
- Add the IEM NEXRAD mosaics to `/net`: `iemCompositeUrl`, `iemCompositeLatestUrl`, `iemWorldFileUrl`, `iemCompositeTime`, `parseWorldFile`, `iemCompositeGrid` and `iemCompositeValue` for `n0q` and `n0r`, with `IEM_COMPOSITE_SOURCE`. The world-file name and grid corner follow IEM's documentation and were not read from a file; IEM is not checked for CORS.
- `/nexrad/feed` gains `listLevel3ProductDay`, `level3ProductTimeListing` and `parseLevel3ProductKey` for any Level III product (NVW, TDWR radials), with `TDWR_LEVEL3_PRODUCTS` and `VAD_WIND_PROFILE_PRODUCT`.
- Add NHC wind speed probabilities and storm surge to `/net`: `fetchWindProbabilities` (34, 50 and 64 kt bands with the service's colours, `WIND_PROBABILITY_BANDS`), `fetchSurgeBoundary` and `nhcSurgeImageUrl` for the potential storm surge flooding raster, all from the same MapServer as the cone. Built from the service's layer description; its answers were not read and CORS was not checked.

## 2026.12.1-alpha.1

- Add AWC aviation hazard readers to `/net`: `fetchTafs` and `parseTafs` read TAFs with their periods, ceilings and flight categories (`flightCategory`), and `tafAt` gives the conditions at a time with BECMG changes applied and TEMPO and PROB groups beside them; `fetchPireps` reads pilot reports with turbulence and icing layers; `fetchAirSigmets`, `fetchInternationalSigmets` and `fetchGAirmets` read domestic SIGMETs and AIRMETs, international SIGMETs (multi-part areas included) and G-AIRMET snapshots as lon/lat rings with bases and tops in feet; `hazardValidAt` says whether one holds at a time. URL builders (`tafUrl`, `pirepUrl`, `airSigmetUrl`, `isigmetUrl`, `gAirmetUrl`) check their parameters. `AVIATION_SOURCES` registers the five products under a new `aviation` kind.
- Add NDBC readers to `/net`: `fetchNdbcStations` reads the station list, `fetchNdbcLatest` every station's newest report with its position, `fetchNdbcRealtime` a station's last 45 days, `fetchNdbcYear` an archived year (gunzipped) and `fetchNdbcRange` a range across both. Reports come out as `BuoyOb` in metric units (wind in knots), with NDBC's `MM` and nines read as missing and older file layouts read by column name. `OBS_SOURCES` gains `ndbc`.
- Add climate index readers to `/net`: `fetchClimateIndex` reads the Oceanic Niño Index, the Arctic Oscillation, North Atlantic Oscillation and Pacific/North American indices from CPC and the Multivariate ENSO Index v2 from PSL into one monthly series (`parseOni`, `parseMonthlyIndex`, `parsePslTable`, `climateIndexAt`, `CLIMATE_INDICES`). `CLIMATE_SOURCES` gains `cpc-indices` and `psl-indices`.
- Add an HREF ensemble product reader to `/models`: `listHrefRuns`, `listHrefDays` and `listHrefFiles` read the NOMADS directory pages, `fetchHrefInventory` and `findHrefMessage` pick a message by variable, level, forecast and probability threshold, `fetchHrefMessage` reads it by byte range and `fetchHrefField` decodes it on the grid it carries. `HREF_SOURCE` registers it under a new `model` kind.
- `DataSourceKind` gains `aviation` and `model`. AWC, NDBC, CPC, PSL and NOMADS are not checked for CORS: pass a proxy as `baseUrl` or a fetch that rewrites the URL.

## 2026.12.1-alpha.0

- Fix `/met` sounding plate relative humidity: the dendritic growth zone mean and the precipitation panel's saturated-top test now cap RH at 100% and skip missing levels, the same `relativeHumidity` the `/met/plot` time-height section uses.
- Add one time listing shape to `/time`: `TimeListing`, `TimeFrame`, `TimeRange`, `dailyTimeListing`, `staticTimeListing`, `utcDaysInRange` (refuses reversed or oversized ranges), `normalizeFrames` and `framesInRange`. `/nexrad/feed` (`nexradArchiveTimeListing`, `nexradLevel3TimeListing`), `/mrms` (`mrmsTimeListing`) and `/goes/feed` (`goesTimeListing`, capped at `GOES_MAX_LISTING_HOURS`) wrap their existing listings in it.
- Add snapping to `/time`: `snapToFrame` returns the frame a layer shows for the clock, its index and its offset (`nearest`, `before` or `after`, with an optional `maxOffsetMs`); `snapAll` snaps every source to one clock; `formatSnapOffset` labels the offset (`-4 min`, `+1 h 05 min`).
- Add source health records to `/time`: `SourceHealth` keeps a feed's newest good time and last failure; `recordListingSuccess`, `recordListingFailure` and `recordFrames` update it, and `readSourceHealth` reads it against a cadence and publication delay as `ok`, `late`, `stale`, `empty`, `failing` or `unknown`.
- Add registry entries for sources outside `/models`: `DataSourceEntry` in `/net` (origin, archive start and end, CORS check date, listing kind, cadence and latency) with `archiveCovers`, `isCorsReadable`, `healthPolicyFor` and `validateDataSources`; `OBS_SOURCES` (AWC METAR, ISD, IEM ASOS) in `/net`, `NEXRAD_SOURCES` in `/nexrad/feed`, `MRMS_SOURCE` in `/mrms`, and `GOES_SATELLITES` with `goesSatellitesOn` and `goesSatelliteFor` (which satellite held East or West on a date) in `/goes/feed`.
- Fix `/models` GFS object URLs for archived runs before the 22 Mar 2021 12z cycle, which the bucket keeps directly under the cycle directory instead of `atmos/`.
- Add model runs for any archived date to `/models`: `access.archiveStart` on datasets (HRRR from 30 Jul 2014, GFS from 1 Jan 2021), `modelArchiveCovers`, `cycleInitsBetween` and `cycleInitsOnDay` (no requests), `listRunsBetween` (published steps per run, probed a few at a time), `modelRunTimeListing`, and `snapRunStep` with `formatRunStep`, which pick the run and step that show a valid time and label it `F03 from 12Z`.
- Add GOES archive listings to `/goes/feed`: `listGoesArchive` and `goesArchiveTimeListing` list a band from the satellite that held East or West on each UTC day (GOES-16, 17, 18 or 19) in whatever scan mode it used (`GOES_ANY_SCAN_MODE`, for GOES-16's mode 3 before April 2019); frames carry their satellite and bucket (`goesArchiveUrl`).
- `/nexrad/feed` lists Level II archive days before mid-2016: `parseArchiveKey` accepts the archive's gzip keys (`_V06.gz`, `_V03.gz`, unversioned `.gz` before 2008), and `ArchiveObject` gains `archiveVersion` and `gzip` so a reader knows to gunzip and which volumes may hold message type 1 records. `Level3Object` is now its own interface.
- Add NAM 12 km (grid 218) to `/models` from its archive, 16 Sep 2021 to its last run at 06 UTC on 3 Nov 2026. `access.archiveEnd` marks a model that is no longer published, and the run listings stop at it.
- Add the URMA 2.5 km hourly analysis to `/models` (temperature, dewpoint, 10 m wind and gust, visibility, ceiling, cloud cover), indexed from 17 Apr 2024, in a new Analysis group. A dataset whose only step is 0 may reuse one object path for every step.
- Add NDFD grids from `noaa-ndfd-pds` to `/models` (archive from 16 Apr 2020): issuance listings by element, region and day range (`listNdfdIssuances`, `ndfdTimeListing`), a bundle index from bytes in hand or from one small range read per message (`indexNdfdBundle`, `scanNdfdBundle`), and the message valid at a clock time (`ndfdMessageAt`). Covers temperature, dewpoint, highs and lows, humidity, sky cover, wind, gust, amount and 12-hour chance of precipitation.
- Add GMGSI, the global hourly mosaic of geostationary imagery: `/goes/feed` lists a channel (longwave and shortwave IR, visible, water vapor, and shortwave reflectance until 3 Jun 2025) by UTC day from 12 Jul 2021 in both of the bucket's naming styles, one frame an hour (`listGmgsiDay`, `gmgsiTimeListing`, `parseGmgsiKey`, `GMGSI_CHANNELS`, `GMGSI_SOURCE`); `/goes` reads a file's 4999×3000 image of 0–255 counts (`readGmgsi`) and maps pixels to and from latitude and longitude on its fixed Mercator grid (`gmgsiLatOfRow`, `gmgsiRowOfLat`, `gmgsiLonOfCol`, `gmgsiColOfLon`, `gmgsiValueAt`).
- Add an ISD (NCEI Global Hourly) client to `/net`: `fetchIsdYear` and `fetchIsdRange` read a station's yearly CSV from `noaa-global-hourly-pds`, and `parseIsdCsv` decodes its wind, gust, temperature, dewpoint, pressure, altimeter, visibility, cloud layers and hourly precipitation, with the METAR text and its weather groups. Reports come out as `SurfaceOb` (°C, knots, metres, hPa, mm), the shape every surface archive client returns, with `metarWeather`, `maxSkyCover` and `ceilingOf`.
- Add the IEM ASOS/AWOS client to `/net`: `iemAsosUrl`, `fetchIemAsos` and `parseIemAsosCsv` read one station's METAR and SPECI archive as `SurfaceOb`s in metric units, and `fetchIemNetwork` lists the stations of a network. Pass a proxy as `baseUrl`; IEM is not checked for CORS.
- Add IEM product archive clients to `/net`: `fetchIemWarnings` reads storm-based warning polygons valid at a time or issued over a range, `fetchIemMcdsAt` and `fetchIemOutlooksAt` read SPC mesoscale discussions and convective outlooks at a point, and `fetchIemText` splits NWS text products by AWIPS id and dates their headings. `PRODUCT_SOURCES` registers the archive.
- Add the U.S. Climate Normals client to `/net`: `fetchNormals` reads a station's daily, monthly, hourly or annual normals for 1991-2020, 1981-2010 or 2006-2020 from the public bucket, `parseNormalsCsv` keeps each value with its flags and years, and `normalValue` looks one up by month, day and hour. `CLIMATE_SOURCES` registers it.
- Add ProbSevere storm objects to `/mrms`: `listProbSevereDay` and `probSevereTimeListing` list the two-minute snapshots in the MRMS bucket from 14 Oct 2020, `parseProbSevere` reads v3 objects with their severe, hail, wind and tornado probabilities and the older single-probability format, and `advectProbSevere` moves an object along its motion. `PROBSEVERE_SOURCE` registers it.
- Add dprog/dt and postage-stamp run sets to `/models`: `dprogdtInits` names the cycles whose runs reach a valid time, `dprogdtRunSet` picks the published runs that show it at an exact step, newest first, `postageStampSet` lays out every member of an ensemble run and `modelStampSet` lines up several models at one valid time.
- Add `streamlines` to `/models`: evenly spaced streamlines of a wind field over a lat/lon box, traced both ways from a seed grid and stopped where they near another line, leave the box, reach calm or missing wind or close on themselves. It takes the same `WindSampler` as `integrateTrajectory` and returns each line with its speeds.
- Add area statistics and histograms to `/models`: `areaSamples` takes the cells of any gridded field inside a polygon, multipolygon or lat/lon box (antimeridian included), weighted by their ground area; `summarizeArea` and `areaStats` give count, missing cells, area, mean, standard deviation, range, area-weighted percentiles and the share of the area at or above thresholds; `areaHistogram` bins the samples by explicit edges, a bin width or a bin count, by cells and by area.
- Add station plots to `/met/plot`: `stationPlotModel` lays out a surface observation as a station model (temperature and dewpoint in °F or °C, coded sea-level pressure, visibility in statute miles, gust, sky cover in eighths, the wind barb or calm, and the WMO present-weather code from METAR groups via `presentWeatherCode`); `barbGeometry` draws the barb pointing into the wind with its barbs on the low-pressure side, either hemisphere; `thinStationPlots` keeps the plots that do not overlap, by priority. A `SurfaceOb` from `/net` can be passed as it is.
- Add storm report and warning-polygon queries to `/net`: `lsrToReport` and `spcToReport` bring IEM local storm reports and SPC daily reports to one `StormReport` shape (hail in inches, wind in knots, damage flagged); `filterReports` selects by area, time, kind and severity; `warningsAt` finds the warnings in effect at a place and time; `verifyWarnings`, `unwarnedReports` and `verificationSummary` score warnings against reports (hits, lead times, misses, success ratio and probability of detection), with an optional grace period after a polygon ends.
- Add GRLevelX colour tables to `/colormap`: `parsePal` reads a `.pal` file (`Product`, `Units`, `Step`, `Scale`, `Offset`, `RF`, and `Color`, `Color4`, `SolidColor` and `SolidColor4` lines, two-colour gradients included); `palColorAt` colours a value as the table does, transparent below its first entry; `palToColormap` turns it into a `Colormap` for `mapValueToRgba` and colormap textures, in data units by default.
- Add a catalog search index to `/net` and `/models`: `buildCatalogIndex` and `searchCatalog` find data sources, model datasets or any other items by words (prefixes and common weather synonyms such as dBZ for reflectivity), by variable, by kind, by whether they cover a point or box (antimeridian included) and by whether their archive holds a time; `catalogItemFromSource` turns a registry entry into an item, and `modelCatalogItems` every model dataset, with its fields, provider, grid extent and archive dates.

## 2026.11.22-alpha.1

- Fix `/goes` `AbiFile.readRows` and `bandRange` on tiled chunks (MCMIP bands, e.g. 250×250 CONUS, 226×226 Full Disk), which threw `row reads need full-width chunks`. Tiles are stitched into full rows; columns with no stored chunk read as fill.

## 2026.11.12-alpha.1

- Add `/colormap`: `Colormap` types, `mapValueToRgba`, `createColormapTextureData`, `findColormapByKey`, `normalizeColormapKey`, `isValidRgb`, `extractColormaps` and legend helpers.
- Add `/geo` `distanceMeters` and solar helpers (`solarPosition`, `declinationDeg`, `dayOfYear`, `pathFraction`, `oppositeAltitude`).
- Add `/time` `nearestFrameWindow` and `framesForTimeline`.
- Add `/net` `parseS3Listing`, `listS3Pages` and `SharedTask`.
- Add `/alerts` discussion expiry helpers with an injectable clock for `createExpiryWatch`.
- Add `/met` wind-speed unit conversion and `steadmanApparentTemperature`.
- Add `/grib2` `packedOf` and `physicalOf`.
- Add `/goes` pure tables and projection: sectors, bands, products, RGB composites, `pyramidFromWire`, `lonLatToPixel`, `pixelToLonLat`, `lonLatToScan`, `scanToLonLat`, `zenithDeg`; `Hdf5File` is exported and reads float32 datasets (`dataset`, `floats`).
- Add `/goes/feed`: bucket listings and timelines, `ReadAheadSource`, `streamAbi`, `GoesBandCache` over an injected `ResponseStore`, tile pyramid and draw planning.
- Add `/nexrad` pure tables and geometry: station table, moment catalog, `ChunkSequence`, `ElevationAssembler` and elevation planning, `groupTilts`, beam geometry and sweep sampling.
- Add `/nexrad/feed`: archive, chunk and Level III listings, volume timelines and live polling, `receivingState`, `runLevel3Job`, `CacheStoragePrefixStore` over an injected `ResponseStore`.
- Add `/met` column building (`buildColumn`), plate panels (`stormSlinky`, `thetaEProfile`, `dendriticGrowthZone`, `precipitationPanel`), `soundingCsv`, `windFromComponents`, the `ColumnSeries` type and observed radiosondes (`fetchRaobStations`, `fetchRaobColumn`, `nearestRaobStations`, `parseRaobColumn`, `recentRaobLaunches`).
- Add `/met/plot`: Skew-T, hodograph, wind-barb and time-height geometry.
- Add `/net` `ResponseStore`, the injected persistent byte cache type.
- Add `/net` per-instance SPC, WPC (including surface analysis and winter precipitation probabilities), IEM reports, Open-Meteo and NHC clients with injected fetch, upstream URLs and request identity; METAR normalization and public-feed response types. Open-Meteo persistence is opt-in through injected storage; PWPF geometry processing is caller-owned.
- Add `/mrms`: bucket listing, product catalog, lightning sampling, volume geometry and profile sampling, and `GzCache` over an injected `ResponseStore`.
- Add `/models`: grid projections with GLSL, wind rotation, gradients, trajectories, isobars, recipes and tiling, `ModelFetcher`/`RangeSource`/`ModelMessageCache` (over an injected `ResponseStore`) with GRIB2 index and NetCDF adapters on the `/goes` HDF5 reader, the dataset registry with its configs (`MODEL_CONFIGS`, `getDataset`, `validateConfigs`), comparison math and HAFS storm tracks. An `om` source needs a host-supplied adapter loader: the Open-Meteo reader is GPL-2.0 and not included.

## 2026.11.8-alpha.3

- Export float16 conversion and level reduction helpers from `/grib2`.
- Export transport, allowed-feed URL and payload normalization helpers from `/net`.
- Export the GOES `inflate` helper alongside `InflateError`.
- Allow NWS and WWA clients to omit the browser-controlled User-Agent header with `userAgent: null`.

## 2026.11.8-alpha.2

- **Breaking:** `NWSAPI` and `WWAAPI` methods are now instance methods. Create
  clients with `createNWSClient({ userAgent, baseUrl })` and
  `createWWAClient({ userAgent, baseUrl })`. `setNwsUserAgent` is removed.
- `createNWSAlertSource` and `createWWAAlertSource` accept injected clients.
- One `DEFAULT_NWS_USER_AGENT` replaces the per-package defaults; the
  `typeof window` User-Agent sniffing is gone.
- `/net` also exports `DEFAULT_NWS_USER_AGENT`, `nwsHeaders` and
  `normalizeUpstreamBaseUrl`.
- Add lint, format, coverage-threshold and test-type checks; remove the
  unwired decoders bench.
- `@types/geojson` is now a caret range (`^7946.0.16`).
- Add `api-surface.json` and `npm run api:check` / `api:update`: CI fails when
  the public runtime exports change without a reviewed snapshot update.
- Declaration maps are no longer generated (the sources are not shipped).
- The `alerts` presentation exports (`warningCopy`, `heroTitleForAlert`,
  `getEventColors`, `selectAlertsToSound`, dismissals, dashboard significance)
  are tagged `@experimental` and may change in any release.
- Docs no longer refer to an external Website; the stale met consumer map is
  removed.

## 2026.11.8-alpha.1

- Add the portable `/met` sounding science entry: thermodynamics, parcels,
  wind kinematics, indices, composites and memoised analysis, preserving
  Website numerical results.
- Add `repository` metadata for npm provenance.
- Add the npm publish workflow that ships the package from `main`.

## 2026.11.8-alpha.0

- Consolidated `@edgewarn/core` and `@edgewarn/decoders` into the single
  `@edgewarn/web-utils` package (geometry, time, clients, decoders).
