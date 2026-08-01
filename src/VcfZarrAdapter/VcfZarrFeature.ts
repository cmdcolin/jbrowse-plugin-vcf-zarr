import { getSOTermAndDescription } from './soTerms'

import type { GenotypeStringCache, IntegerArray } from './genotypes'
import type { Feature } from '@jbrowse/core/util'
import type { BoolArray } from 'zarrita'

// One `variant_<NAME>` column, sliced to the rows a query returned. `width` is
// the trailing dimension — VCF Number, so 1 for a scalar-per-variant field.
// Tagged rather than sniffed: a Zarr bool column is a VCF Flag and reads
// through BoolArray.get, while every other dtype indexes directly, and the two
// have no structural difference to branch on.
export type InfoColumn =
  | { kind: 'flag'; values: BoolArray }
  | { kind: 'string'; width: number; values: string[] }
  | {
      kind: 'number'
      width: number
      values: IntegerArray | Float32Array | Float64Array
    }

// Every column of one region's variant rows, decoded once and shared by every
// feature the query yields. A feature is a row index into this: 1000 features
// over 2504 samples is one 5 MB Int8Array and 1000 small objects, not 1000
// copies of a genotype block.
export interface VariantSlab {
  refName: string
  idPrefix: string
  // absolute row index of the slab's first row, so feature ids stay stable
  // across queries that start at different chunks
  rowOffset: number
  numRows: number
  // 1-based VCF POS
  positions: IntegerArray
  contigs: IntegerArray
  // BCF rlen: the record's span on the reference, already accounting for
  // INFO.END / SVLEN on symbolic alleles
  lengths: IntegerArray | undefined
  alleles: string[]
  numAlleleColumns: number
  ids: string[] | undefined
  qualities: Float32Array | Float64Array | undefined
  filterFlags: BoolArray | undefined
  filterIds: string[]
  info: Map<string, InfoColumn>
  altMetaIds: Set<string>
  // absent for a sites-only store
  calls: IntegerArray | undefined
  phasedFlags: BoolArray | undefined
  ploidy: number
  sampleNames: string[]
  genotypeCache: GenotypeStringCache
}

// The spec's missing ('.') and fill ('') sentinels for a string field.
function definedString(value: string | undefined) {
  return value === undefined || value === '' || value === '.'
    ? undefined
    : value
}

// The spec's missing/fill sentinels for a numeric field: -1 and -2 for int,
// NaN for float. Dropping them is what keeps a Number=A field from reporting
// an allele the record does not have. It also means a genuine int of -1 is
// unrepresentable — that is the encoding's tradeoff, not a choice here, and it
// is why bio2zarr also writes optional `<name>_mask` companions.
function definedNumber(value: number | undefined) {
  return value === undefined ||
    Number.isNaN(value) ||
    value === -1 ||
    value === -2
    ? undefined
    : value
}

export default class VcfZarrFeature implements Feature {
  private slab: VariantSlab
  private row: number
  private genotypesCache: Record<string, string> | undefined
  private soTerm: [string, string] | undefined

  constructor(slab: VariantSlab, row: number) {
    this.slab = slab
    this.row = row
  }

  id() {
    return `${this.slab.idPrefix}-${this.slab.rowOffset + this.row}`
  }

  parent() {
    return undefined
  }

  children() {
    return undefined
  }

  private get start() {
    return this.slab.positions[this.row]! - 1
  }

  private get ref() {
    return this.slab.alleles[this.row * this.slab.numAlleleColumns] ?? ''
  }

  private get alt() {
    const { alleles, numAlleleColumns } = this.slab
    const base = this.row * numAlleleColumns
    const result: string[] = []
    for (let i = 1; i < numAlleleColumns; i++) {
      const allele = definedString(alleles[base + i])
      if (allele !== undefined) {
        result.push(allele)
      }
    }
    return result
  }

  private get typeAndDescription() {
    this.soTerm ??= getSOTermAndDescription(
      this.ref,
      this.alt,
      this.slab.altMetaIds,
    )
    return this.soTerm
  }

  private get filter() {
    const { filterFlags, filterIds } = this.slab
    if (!filterFlags) {
      return undefined
    }
    const base = this.row * filterIds.length
    const passing = filterIds.filter((_, i) => filterFlags.get(base + i))
    return passing.length > 0 ? passing.join(';') : '.'
  }

  private get infoObject() {
    const info: Record<string, unknown> = {}
    for (const [name, column] of this.slab.info) {
      if (column.kind === 'flag') {
        // a VCF Flag round-trips as a boolean column; false means absent
        if (column.values.get(this.row)) {
          info[name] = true
        }
      } else {
        const { width } = column
        const entries: (string | number)[] = []
        for (let i = 0; i < width; i++) {
          const index = this.row * width + i
          const value =
            column.kind === 'string'
              ? definedString(column.values[index])
              : definedNumber(column.values[index])
          if (value !== undefined) {
            entries.push(value)
          }
        }
        // VCF INFO values are lists even at Number=1, which is the shape
        // JBrowse's SV jexl and the feature widget read (`INFO.END[0]`).
        if (entries.length > 0) {
          info[name] = entries
        }
      }
    }
    return info
  }

  get(name: 'refName'): string
  get(name: 'name' | 'type' | 'id' | 'source' | 'REF' | 'FILTER' | 'FORMAT'):
    | string
    | undefined
  get(name: 'start' | 'end'): number
  get(name: 'phase'): 0 | 1 | 2 | undefined
  get(name: 'strand'): -1 | 0 | 1 | undefined
  get(name: 'score' | 'QUAL'): number | undefined
  get(name: 'subfeatures'): Feature[] | undefined
  get(name: 'ALT'): string[]
  get(name: 'INFO'): Record<string, unknown>
  get(name: 'genotypes'): Record<string, string>
  get(field: string): unknown
  get(field: string): unknown {
    const { slab, row } = this
    switch (field) {
      case 'refName':
        return slab.refName
      case 'start':
        return this.start
      case 'end':
        return (
          this.start + (slab.lengths ? slab.lengths[row]! : this.ref.length)
        )
      case 'name':
        return slab.ids ? definedString(slab.ids[row]) : undefined
      case 'type':
        return this.typeAndDescription[0]
      case 'description':
        return this.typeAndDescription[1]
      case 'REF':
        return this.ref
      case 'ALT':
        return this.alt
      case 'QUAL':
      case 'score': {
        const quality = slab.qualities?.[row]
        return quality === undefined || Number.isNaN(quality)
          ? undefined
          : quality
      }
      case 'FILTER':
        return this.filter
      // Genotype is the only FORMAT field a VCF Zarr query reads here, so the
      // displays that sniff FORMAT (the phase-set color-by) correctly see it
      // is not on offer rather than being told it is.
      case 'FORMAT':
        return slab.calls ? 'GT' : undefined
      case 'INFO':
        return this.infoObject
      case 'genotypes':
        return this.genotypes()
      case 'samples':
        return this.samples()
      default:
        return undefined
    }
  }

  private genotypes() {
    if (!this.genotypesCache) {
      const genotypes: Record<string, string> = {}
      this.processGenotypes((str, start, end, sampleIdx) => {
        genotypes[this.slab.sampleNames[sampleIdx]!] = str.slice(start, end)
      })
      this.genotypesCache = genotypes
    }
    return this.genotypesCache
  }

  private samples() {
    const genotypes = this.genotypes()
    const samples: Record<string, { GT: string[] }> = {}
    for (const name in genotypes) {
      samples[name] = { GT: [genotypes[name]!] }
    }
    return samples
  }

  // The allocation-free genotype iteration the multi-sample displays prefer.
  // Genotype strings are interned, so passing one with start 0 honors the
  // contract (a string plus offsets into it) without building a per-sample
  // substring, and the whole record costs no allocation at all.
  processGenotypes(
    callback: (
      str: string,
      start: number,
      end: number,
      sampleIdx: number,
    ) => unknown,
  ) {
    const { calls, phasedFlags, ploidy, sampleNames, genotypeCache } = this.slab
    if (calls) {
      const rowBase = this.row * sampleNames.length * ploidy
      for (let sample = 0; sample < sampleNames.length; sample++) {
        const genotype = genotypeCache.get(
          calls,
          rowBase + sample * ploidy,
          ploidy,
          phasedFlags?.get(this.row * sampleNames.length + sample) ?? false,
        )
        if (genotype !== undefined) {
          callback(genotype, 0, genotype.length, sample)
        }
      }
    }
  }

  toJSON() {
    const [type, description] = this.typeAndDescription
    return {
      uniqueId: this.id(),
      refName: this.slab.refName,
      start: this.start,
      end: this.get('end'),
      name: this.get('name'),
      type,
      description,
      REF: this.ref,
      ALT: this.alt,
      QUAL: this.get('QUAL'),
      FILTER: this.filter,
      INFO: this.infoObject,
      samples: this.samples(),
    }
  }
}
