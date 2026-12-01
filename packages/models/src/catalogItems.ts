import type { CatalogBox, CatalogItem } from '@edgewarn/web-utils/net';
import { fieldsForModel } from './catalog.ts';
import { getDataset, MODEL_IDS } from './datasets.ts';
import type { ModelId } from './datasets.ts';
import { projectionFor } from './projection/index.ts';

/** What a model catalog item carries back to the host. */
export interface ModelCatalogData {
    datasetId: ModelId;
}

/** The lng/lat boxes a dataset's grid covers, or null when it has no grid of its own to measure. */
function gridCoverage(id: ModelId): CatalogBox[] | null {
    try {
        const proj = projectionFor(getDataset(id).grid);
        return proj
            .rectBounds(0, 0, proj.nx - 1, proj.ny - 1)
            .map(([west, south, east, north]) => ({ west, south, east, north }));
    } catch {
        return null;
    }
}

/**
 * Every model dataset as a search-index item (see `buildCatalogIndex` in `/net`): its fields as
 * variables, provider and category as keywords, its grid's extent as coverage and its archive dates.
 */
export function modelCatalogItems(ids: readonly ModelId[] = MODEL_IDS): CatalogItem<ModelCatalogData>[] {
    return ids.map((id) => {
        const ds = getDataset(id);
        const fields = fieldsForModel(id).filter((f) => !f.overlay);
        return {
            id,
            label: ds.label,
            kind: 'model',
            variables: fields.map((f) => f.label),
            keywords: [
                ds.shortLabel,
                ds.about.provider,
                ds.about.category,
                ...(ds.ensemble ? ['ensemble'] : []),
                // GRIB short names (`TMP`, `REFC`), so a search by the file's own name finds the model.
                ...new Set(fields.flatMap((f) => f.inputs.map((sel) => sel.variable))),
            ],
            coverage: gridCoverage(id),
            start: ds.access.archiveStart ?? null,
            end: ds.access.archiveEnd ?? null,
            history: true,
            data: { datasetId: id },
        };
    });
}
