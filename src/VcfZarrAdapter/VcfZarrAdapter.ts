import { BaseFeatureDataAdapter } from '@jbrowse/core/data_adapters/BaseAdapter'
import { updateStatus } from '@jbrowse/core/util'
import { ObservableCreate } from '@jbrowse/core/util/rxjs'

import VcfZarrFeature from './VcfZarrFeature'
import { GenotypeStringCache } from './genotypes'
import { canReadContiguously, readContiguousRows } from './readRows'
import {
  chunkRowRuns,
  contigsWithData,
  makeRegionIndex,
  selectChunks,
  toRuns,
} from './regionIndex'
import { parseAltMetaIds } from './soTerms'
import {
  asBooleans,
  asFloats,
  asInfoColumn,
  asIntegers,
  asStrings,
} from './zarrColumns'
import { openZarrGroup } from '../zarrStore'

import type { InfoColumn, VariantSlab } from './VcfZarrFeature'
import type { IntegerArray } from './genotypes'
import type { RegionIndex, RowRun } from './regionIndex'
import type { BaseOptions } from '@jbrowse/core/data_adapters/BaseAdapter'
import type { Feature, Region } from '@jbrowse/core/util'
import type { Observable } from 'rxjs'
import type {
  Array as ZarrArray,
  Chunk,
  DataType,
  FetchStore,
  Slice,
} from 'zarrita'

type AnyArray = ZarrArray<DataType, FetchStore>

// Genotypes are int8 under blosc/zstd with a bitshuffle filter, which on real
// cohorts lands between 20x and 120x — 1000 Genomes chr22 phase 3 compresses a
// 1000-variant x 2504-sample chunk from 5.0 MB down to 45 KB. The byte gate
// needs its number before anything is downloaded, so it assumes the pessimistic
// end: over-estimating only raises the "region too large" banner sooner, while
// under-estimating lets a runaway fetch through.
const MIN_GENOTYPE_COMPRESSION_RATIO = 20

// Rows this close together stay in one run rather than becoming two requests
// per column. Sized so a handful of stray spanning records fold into their
// neighbours; a genotype row is ~5 KB decoded on a 2504-sample cohort, so the
// slack is cheap next to a round trip.
const ROW_RUN_MERGE_GAP = 64

const REQUIRED_COLUMNS = ['variant_position', 'variant_contig', 'variant_allele']

// Optional in the spec, so a store missing one loses that field rather than
// failing to open. A sites-only store has no call_genotype at all.
const OPTIONAL_COLUMNS = [
  'variant_length',
  'variant_id',
  'variant_quality',
  'variant_filter',
  'call_genotype',
  'call_genotype_phased',
]

interface VcfZarrMeta {
  contigNames: string[]
  contigIndexes: Map<string, number>
  sampleNames: string[]
  filterIds: string[]
  altMetaIds: Set<string>
  regionIndex: RegionIndex
  numVariants: number
  variantsPerChunk: number
  ploidy: number
  numAlleleColumns: number
  infoPaths: string[]
  columns: Map<string, AnyArray>
}

/**
 * Reads a VCF Zarr store (https://github.com/sgkit-dev/vcf-zarr-spec) as
 * variant features, so a multi-sample variant track pulls one genotype chunk
 * per screenful instead of the whole VCF text for the region. The store's
 * `region_index` turns a locus into chunk arithmetic; the sample list, contigs
 * and filter ids come from the store's own arrays, so the config is just the
 * location.
 */
export default class VcfZarrAdapter extends BaseFeatureDataAdapter {
  private setupP?: Promise<VcfZarrMeta>

  private async setupPre(opts?: BaseOptions) {
    const { statusCallback = () => {} } = opts ?? {}
    const zarr = await import('zarrita')
    const group = await updateStatus(
      'Downloading zarr metadata',
      statusCallback,
      () =>
        openZarrGroup({
          adapterName: 'VcfZarrAdapter',
          location: this.getConf('zarrLocation'),
          pluginManager: this.pluginManager,
          // a VCF Zarr is dozens of sibling arrays, so consolidated metadata
          // is the difference between 1 setup request and ~17
          consolidated: true,
        }),
    )
    const openArray = (path: string) =>
      zarr.open.v3(group.resolve(path), { kind: 'array' })
    const openOptional = (path: string) =>
      openArray(path).catch(() => undefined)

    const infoPaths = this.infoFieldPaths()
    const paths = [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS, ...infoPaths]
    const [
      contigIdArray,
      sampleIdArray,
      regionIndexArray,
      filterIdArray,
      columnArrays,
    ] = await Promise.all([
      openArray('contig_id'),
      openArray('sample_id'),
      openArray('region_index').catch(() => {
        throw new Error(
          'VcfZarrAdapter needs the store to carry a region_index array: without one, finding the variants that overlap a locus is a binary search whose every probe is a chunk download. Rewrite the store with a recent vcf2zarr, which writes one by default.',
        )
      }),
      openOptional('filter_id'),
      Promise.all(
        paths.map(path =>
          REQUIRED_COLUMNS.includes(path) ? openArray(path) : openOptional(path),
        ),
      ),
    ])

    const [contigs, samples, regionIndexRows, filters] = await Promise.all([
      zarr.get(contigIdArray),
      zarr.get(sampleIdArray),
      zarr.get(regionIndexArray),
      filterIdArray ? zarr.get(filterIdArray) : undefined,
    ])

    const columns = new Map<string, AnyArray>()
    for (const [i, path] of paths.entries()) {
      const array = columnArrays[i]
      if (array) {
        columns.set(path, array)
      }
    }
    const positions = columns.get('variant_position')!
    const contigNames = asStrings('contig_id', contigs)
    return {
      contigNames,
      contigIndexes: new Map(contigNames.map((name, i) => [name, i])),
      sampleNames: asStrings('sample_id', samples),
      filterIds: filters ? asStrings('filter_id', filters) : [],
      altMetaIds: parseAltMetaIds(group.attrs.vcf_meta_information),
      regionIndex: makeRegionIndex(asIntegers('region_index', regionIndexRows)),
      numVariants: positions.shape[0]!,
      variantsPerChunk: positions.chunks[0]!,
      ploidy: columns.get('call_genotype')?.shape[2] ?? 0,
      numAlleleColumns: columns.get('variant_allele')?.shape[1] ?? 0,
      infoPaths: infoPaths.filter(path => columns.has(path)),
      columns,
    }
  }

  async setup(opts?: BaseOptions) {
    this.setupP ??= this.setupPre(opts).catch((e: unknown) => {
      this.setupP = undefined
      throw e
    })
    return this.setupP
  }

  private infoFieldPaths() {
    const fields: unknown = this.getConf('infoFields')
    return Array.isArray(fields)
      ? fields.map(field => `variant_${String(field)}`)
      : []
  }

  public async getRefNames(opts?: BaseOptions) {
    const { contigNames, regionIndex } = await this.setup(opts)
    const present = contigsWithData(regionIndex)
    return contigNames.filter((_, i) => present.has(i))
  }

  public async getSources(_regions: Region[], opts?: BaseOptions) {
    const { sampleNames } = await this.setup(opts)
    return sampleNames.map(name => ({ name }))
  }

  // The chunks a region resolves to, or undefined when it touches none.
  private async resolveChunks(region: Region, opts?: BaseOptions) {
    const meta = await this.setup(opts)
    const contigIndex = meta.contigIndexes.get(region.refName)
    const span =
      contigIndex === undefined
        ? undefined
        : selectChunks(meta.regionIndex, contigIndex, region.start, region.end)
    return span === undefined || contigIndex === undefined
      ? undefined
      : { meta, contigIndex, span }
  }

  // Compressed bytes the region would download, for the region-too-large gate.
  // Free: region_index already carries the record count of every matched chunk,
  // so this is arithmetic over data read at setup, with no request of its own.
  public async getRegionByteSize(regions: Region[], opts?: BaseOptions) {
    const { sampleNames, ploidy } = await this.setup(opts)
    const bytesPerRecord = Math.max(1, sampleNames.length * ploidy)
    const resolved = await Promise.all(
      regions.map(region => this.resolveChunks(region, opts)),
    )
    const records = resolved.reduce(
      (total, entry) => total + (entry?.span.numRecords ?? 0),
      0,
    )
    return (records * bytesPerRecord) / MIN_GENOTYPE_COMPRESSION_RATIO
  }

  // Read one column over one row run, sliced on the variants dimension and
  // taken whole on the rest.
  private async readColumn(array: AnyArray, run: RowRun) {
    const zarr = await import('zarrita')
    const rows = zarr.slice(run.start, run.end)
    return zarr.get(
      array,
      array.shape.map<Slice | null>((_, i) => (i === 0 ? rows : null)),
    )
  }

  // Which rows of the matched chunks actually overlap. Reads only the three
  // narrow positional columns, which cost ~4 KB a chunk against the ~45 KB a
  // genotype chunk costs and, more to the point, ~1% of the copy.
  private async resolveOverlappingRows(
    region: Region,
    meta: VcfZarrMeta,
    contigIndex: number,
    chunks: number[],
  ) {
    const runs = chunkRowRuns(chunks, meta.variantsPerChunk, meta.numVariants)
    const positionArray = meta.columns.get('variant_position')
    const contigArray = meta.columns.get('variant_contig')
    const lengthArray = meta.columns.get('variant_length')
    if (!positionArray || !contigArray) {
      throw new Error(
        'VCF Zarr store is missing variant_position or variant_contig',
      )
    }
    const scanned = await Promise.all(
      runs.map(async run => ({
        run,
        positions: asIntegers(
          'variant_position',
          await this.readColumn(positionArray, run),
        ),
        contigs: asIntegers(
          'variant_contig',
          await this.readColumn(contigArray, run),
        ),
        lengths: lengthArray
          ? asIntegers(
              'variant_length',
              await this.readColumn(lengthArray, run),
            )
          : undefined,
      })),
    )
    const rows: number[] = []
    for (const { run, positions, contigs, lengths } of scanned) {
      for (let i = 0; i < positions.length; i++) {
        const start = positions[i]! - 1
        const end = start + (lengths ? lengths[i]! : 1)
        if (
          contigs[i] === contigIndex &&
          end > region.start &&
          start < region.end
        ) {
          rows.push(run.start + i)
        }
      }
    }
    // Merged across small gaps: every run is another request per column, and a
    // few extra rows are far cheaper than another round trip.
    return toRuns(rows, ROW_RUN_MERGE_GAP)
  }

  // One slab per row run. Two phases, and the extra round trip is bought back
  // many times over: zarrita's copy out of a decoded chunk scales with the rows
  // requested (one row from a 1000-row genotype chunk is 9 ms where all 1000
  // are 484 ms), so narrowing from the chunk-aligned span to the rows that
  // actually overlap is the single biggest cost in a query.
  private async fetchSlabs(region: Region, opts: BaseOptions = {}) {
    const resolved = await this.resolveChunks(region, opts)
    if (!resolved) {
      return undefined
    }
    const { meta, contigIndex, span } = resolved
    const present = [
      ...REQUIRED_COLUMNS,
      ...OPTIONAL_COLUMNS,
      ...meta.infoPaths,
    ].flatMap(path => {
      const array = meta.columns.get(path)
      return array ? [{ path, array }] : []
    })
    const slabs = await updateStatus(
      'Downloading variants',
      opts.statusCallback,
      async () => {
        const runs = await this.resolveOverlappingRows(
          region,
          meta,
          contigIndex,
          span.chunks,
        )
        // Whether call_genotype goes through readContiguousRows is decided
        // once, here, from the chunk grid alone. `columns` is then the exact
        // list `fetched` is aligned to, and buildSlab is handed that same list
        // — the two used to be filtered separately, and when the fast path did
        // not apply they disagreed by one entry, shifting every column after
        // call_genotype onto the wrong array.
        const genotypeArray = meta.columns.get('call_genotype')
        // Carries the array rather than a boolean, so "is the fast path on"
        // and "which array does it read" cannot disagree.
        const fastArray =
          genotypeArray &&
          canReadContiguously(
            genotypeArray,
            meta.sampleNames.length,
            meta.ploidy,
          )
            ? genotypeArray
            : undefined
        const columns = fastArray
          ? present.filter(({ path }) => path !== 'call_genotype')
          : present
        return Promise.all(
          runs.map(async run => {
            const [fetched, calls] = await Promise.all([
              Promise.all(
                columns.map(({ array }) => this.readColumn(array, run)),
              ),
              fastArray
                ? readContiguousRows(
                    fastArray,
                    run,
                    meta.sampleNames.length,
                    meta.ploidy,
                  )
                : undefined,
            ])
            return this.buildSlab(region, meta, run, columns, fetched, calls)
          }),
        )
      },
    )
    return { slabs, contigIndex }
  }

  private buildSlab(
    region: Region,
    meta: VcfZarrMeta,
    run: RowRun,
    // exactly the columns `fetched` holds, in order — call_genotype is absent
    // from both when the fast path took it
    present: { path: string; array: AnyArray }[],
    fetched: Chunk<DataType>[],
    // read by readContiguousRows; undefined when the store's chunking defeats
    // that fast path, and then call_genotype is in `fetched` like the rest
    fastCalls: IntegerArray | undefined,
  ): VariantSlab {
    const chunks = new Map<string, Chunk<DataType>>()
    for (const [i, { path }] of present.entries()) {
      const chunk = fetched[i]
      if (chunk) {
        chunks.set(path, chunk)
      }
    }
    const positions = chunks.get('variant_position')
    const contigs = chunks.get('variant_contig')
    const alleles = chunks.get('variant_allele')
    if (!positions || !contigs || !alleles) {
      throw new Error(
        'VCF Zarr store is missing variant_position, variant_contig or variant_allele',
      )
    }
    const info = new Map<string, InfoColumn>()
    for (const path of meta.infoPaths) {
      const chunk = chunks.get(path)
      if (chunk) {
        info.set(
          path.replace('variant_', ''),
          asInfoColumn(path, chunk, meta.columns.get(path)?.shape[1] ?? 1),
        )
      }
    }
    const optional = <T>(path: string, read: (chunk: Chunk<DataType>) => T) => {
      const chunk = chunks.get(path)
      return chunk ? read(chunk) : undefined
    }
    return {
      refName: region.refName,
      idPrefix: this.id,
      rowOffset: run.start,
      numRows: run.end - run.start,
      positions: asIntegers('variant_position', positions),
      contigs: asIntegers('variant_contig', contigs),
      lengths: optional('variant_length', c => asIntegers('variant_length', c)),
      alleles: asStrings('variant_allele', alleles),
      numAlleleColumns: meta.numAlleleColumns,
      ids: optional('variant_id', c => asStrings('variant_id', c)),
      qualities: optional('variant_quality', c =>
        asFloats('variant_quality', c),
      ),
      filterFlags: optional('variant_filter', c =>
        asBooleans('variant_filter', c),
      ),
      filterIds: meta.filterIds,
      info,
      altMetaIds: meta.altMetaIds,
      calls: fastCalls ?? optional('call_genotype', c => asIntegers('call_genotype', c)),
      phasedFlags: optional('call_genotype_phased', c =>
        asBooleans('call_genotype_phased', c),
      ),
      ploidy: meta.ploidy,
      sampleNames: meta.sampleNames,
      genotypeCache: new GenotypeStringCache(),
    }
  }

  public getFeatures(
    region: Region,
    opts: BaseOptions = {},
  ): Observable<Feature> {
    return ObservableCreate<Feature>(async observer => {
      const fetched = await this.fetchSlabs(region, opts)
      if (fetched) {
        const { slabs, contigIndex } = fetched
        for (const slab of slabs) {
          for (let row = 0; row < slab.numRows; row++) {
            // The run-merge above can span rows that do not overlap, and a
            // chunk can straddle a contig boundary, so overlap is still
            // decided per row rather than trusted from the run.
            const feature = new VcfZarrFeature(slab, row)
            if (
              slab.contigs[row] === contigIndex &&
              feature.get('end') > region.start &&
              feature.get('start') < region.end
            ) {
              observer.next(feature)
            }
          }
        }
      }
      observer.complete()
    }, opts.stopToken)
  }
}
