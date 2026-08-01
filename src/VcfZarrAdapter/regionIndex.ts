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
  // Ascending, and NOT necessarily contiguous. Collapsing this to a
  // first..last span is very expensive: one long record early in a contig
  // (a 151 kb <CN2> in chunk 0 of 1000 Genomes chr22) matches every query for
  // 151 kb afterwards, so the span from it to the query's own chunks drags in
  // every chunk between, none of which hold an overlapping record.
  chunks: number[]
  // Records in the matched chunks, i.e. an upper bound on the variants the
  // query returns — the byte-size estimate's only input.
  numRecords: number
}

// Half-open range of variant rows, in the array's own global row numbering.
export interface RowRun {
  start: number
  end: number
}

// Consecutive integers collapsed into half-open runs. Rows separated by less
// than `mergeGap` are kept in one run: each run is its own request, and one
// request for a few rows too many beats two requests.
export function toRuns(sorted: number[], mergeGap = 0): RowRun[] {
  const runs: RowRun[] = []
  for (const value of sorted) {
    const last = runs.at(-1)
    if (last && value <= last.end + mergeGap) {
      last.end = Math.max(last.end, value + 1)
    } else {
      runs.push({ start: value, end: value + 1 })
    }
  }
  return runs
}

// The matched chunks as row ranges, clamped to the array's length.
export function chunkRowRuns(
  chunks: number[],
  variantsPerChunk: number,
  numVariants: number,
): RowRun[] {
  return toRuns(chunks).map(({ start, end }) => ({
    start: start * variantsPerChunk,
    end: Math.min(numVariants, end * variantsPerChunk),
  }))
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
  const chunks = new Set<number>()
  let numRecords = 0
  for (let row = 0; row < index.numRows; row++) {
    const base = row * REGION_INDEX_COLUMNS
    if (
      index.rows[base + CONTIG_ID] === contigIndex &&
      index.rows[base + MAX_END_POSITION]! > start &&
      index.rows[base + START_POSITION]! - 1 < end
    ) {
      chunks.add(index.rows[base + CHUNK_INDEX]!)
      numRecords += index.rows[base + NUM_RECORDS]!
    }
  }
  return chunks.size === 0
    ? undefined
    : { chunks: [...chunks].sort((a, b) => a - b), numRecords }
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
