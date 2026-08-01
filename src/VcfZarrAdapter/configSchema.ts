import { ConfigurationSchema } from '@jbrowse/core/configuration'

import type { Instance } from '@jbrowse/mobx-state-tree'

/**
 * #config VcfZarrAdapter
 * #trackType VariantTrack
 * #fileFormat variant | VCF Zarr
 * #gotcha The store is a directory, not a file: point `uri` at the `.vcz`
 * root (the level containing `zarr.json`), with no trailing slash and no
 * `/zarr.json` suffix.
 * #gotcha The store must carry a `region_index` array — `vcf2zarr` writes one
 * by default. Without it a locus can only be found by binary search, and every
 * probe of that search is a chunk download.
 *
 * reads a [VCF Zarr](https://github.com/sgkit-dev/vcf-zarr-spec) store, the
 * columnar encoding of the VCF data model that `bio2zarr`'s `vcf2zarr`
 * produces. Genotypes live in a `(variants, samples, ploidy)` array chunked on
 * both axes, so a screenful of a 2504-sample cohort is one ~45 KB chunk of
 * int8 rather than the whole region's VCF text — no genotype column is parsed
 * out of a line, because there are no lines.
 *
 * #example
 * ```js
 * {
 *   type: 'VcfZarrAdapter',
 *   uri: 'https://example.com/1kg_chr22.vcz',
 * }
 * ```
 */

export function normalizeSnapshot(snap: Record<string, unknown>) {
  return snap.uri
    ? {
        ...snap,
        zarrLocation: {
          uri: snap.uri,
          baseUri: snap.baseUri,
        },
      }
    : snap
}

const VcfZarrAdapter = ConfigurationSchema(
  'VcfZarrAdapter',
  {
    /**
     * #slot
     */
    zarrLocation: {
      type: 'fileLocation',
      defaultValue: {
        uri: '/path/to/my.vcz',
        locationType: 'UriLocation',
      },
    },
    /**
     * #slot
     * INFO fields to read, named without the `variant_` prefix that the store
     * gives them (`['SVTYPE', 'AF']` reads `variant_SVTYPE` and `variant_AF`).
     * Empty by default because each field is its own array, so each one is a
     * request per region — the columnar layout that makes genotypes cheap is
     * what makes "read every INFO field" expensive. Name only the fields a
     * track actually colors, filters or labels by. A field the store does not
     * have is skipped rather than failing.
     */
    infoFields: {
      type: 'stringArray',
      defaultValue: [],
    },
    /**
     * #slot
     * Matches the VcfTabixAdapter default (5 Mb). The estimate this is compared
     * against is chunk-granular and assumes the pessimistic end of genotype
     * compression, so it errs toward raising the banner early.
     */
    fetchSizeLimit: {
      type: 'number',
      description:
        'size in bytes over which to display a warning to the user that too much data will be fetched',
      defaultValue: 5_000_000,
      advanced: true,
    },
  },
  {
    explicitlyTyped: true,

    /**
     * #preProcessSnapshot
     *
     *
     * preprocessor to allow minimal config:
     * ```json
     * {
     *   "type": "VcfZarrAdapter",
     *   "uri": "1kg_chr22.vcz"
     * }
     * ```
     */
    preProcessSnapshot: normalizeSnapshot,
  },
)

export type VcfZarrAdapterConfig = Instance<typeof VcfZarrAdapter>

export default VcfZarrAdapter
