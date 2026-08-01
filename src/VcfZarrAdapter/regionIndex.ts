// The VCF Zarr `region_index` array: one row per (variants-dimension chunk,
// contig) pair, in the column order the spec fixes. It is the whole reason a
// genome browser can read this format — without it, finding the variant rows
// that overlap a locus is a binary search whose every probe is a chunk
// download, which is exactly the sequential-round-trip cost Zarr exists to
// avoid. The array itself is tiny (39 rows for 38k variants, 6 int32 each), so
// it is read once at setup and every later query is arithmetic.
import type { IntegerArray } from './genotypes'

const CHUNK_INDEX = 0
const CONTIG_ID = 1
const START_POSITION = 2
const MAX_END_POSITION = 4
const NUM_RECORDS = 5
export const REGION_INDEX_COLUMNS = 6

export interface RegionIndex {
  rows: IntegerArray
  numRows: number
}

export function makeRegionIndex(rows: IntegerArray): RegionIndex {
  if (rows.length % REGION_INDEX_COLUMNS !== 0) {
    throw new Error(
      `region_index must have ${REGION_INDEX_COLUMNS} columns, got ${rows.length} values`,
    )
  }
  return { rows, numRows: rows.length / REGION_INDEX_COLUMNS }
}

export interface ChunkSpan {
  firstChunk: number
  lastChunk: number
  // Records in the matched chunks, i.e. an upper bound on the variants the
  // query returns — the byte-size estimate's only input.
  numRecords: number
}

// Chunks whose (contig, start..maxEnd) interval overlaps a query. Positions in
// the index are 1-based VCF POS and the max-end column is inclusive, so a
// chunk covers the half-open interval [start - 1, maxEnd) in the 0-based
// coordinates a JBrowse region carries. Uses maxEnd rather than the last POS
// so a symbolic record that spans past the chunk it starts in — a 151 kb
// <CN2> in the first 1000 Genomes chunk here — is still found from its far end.
export function selectChunks(
  index: RegionIndex,
  contigIndex: number,
  start: number,
  end: number,
): ChunkSpan | undefined {
  let firstChunk = -1
  let lastChunk = -1
  let numRecords = 0
  for (let row = 0; row < index.numRows; row++) {
    const base = row * REGION_INDEX_COLUMNS
    if (
      index.rows[base + CONTIG_ID] === contigIndex &&
      index.rows[base + MAX_END_POSITION]! > start &&
      index.rows[base + START_POSITION]! - 1 < end
    ) {
      const chunk = index.rows[base + CHUNK_INDEX]!
      if (firstChunk === -1 || chunk < firstChunk) {
        firstChunk = chunk
      }
      if (chunk > lastChunk) {
        lastChunk = chunk
      }
      numRecords += index.rows[base + NUM_RECORDS]!
    }
  }
  return firstChunk === -1 ? undefined : { firstChunk, lastChunk, numRecords }
}

// Contig indices the store actually holds records for. A VCF header names
// every contig in the assembly (86 of them in the 1000 Genomes chr22 release),
// but only the ones with rows should answer hasDataForRefName.
export function contigsWithData(index: RegionIndex) {
  const contigs = new Set<number>()
  for (let row = 0; row < index.numRows; row++) {
    contigs.add(index.rows[row * REGION_INDEX_COLUMNS + CONTIG_ID]!)
  }
  return contigs
}
