import type { IntegerArray } from './genotypes'
import type { RowRun } from './regionIndex'
import type { Array as ZarrArray, Chunk, DataType, FetchStore } from 'zarrita'

// Read a run of variant rows out of `call_genotype` as one contiguous block.
//
// This exists because zarrita's generic copy walks a selection dimension by
// dimension and reaches its contiguous fast path only at the innermost one, so
// a (variants, samples, ploidy) read via `zarr.get(arr, [rowSlice, null, null])`
// issues `rows x samples` separate two-byte `set` calls. Not an asymptotic
// problem — it is the same number of elements either way — but the per-call
// overhead dominates: 3.4 million of them for a screenful of 1000 Genomes,
// measured at 1493 ms.
//
// But a selection that takes every sample and every haplotype of each variant
// is, by construction, a contiguous span of the chunk: rows are the outermost
// dimension, so `nRows * samples * ploidy` values sit end to end. That makes
// the whole thing one `set` per chunk. Only that shape is handled here; anything
// else returns undefined and the caller uses zarrita's general path, which is
// correct, just slow.
//
// This module is a workaround rather than a design: see
// docs/zarrita-copy-issue.md for a standalone reproducer. The fix is open
// upstream as zarrita.js#443, so this can go away once a release carries it —
// though `getChunk` is a supported API and there is nothing wrong with
// continuing to use it either.

// Whether the fast path applies, from the chunk grid alone. Separate from the
// read and synchronous on purpose: the caller has to know which columns it is
// fetching *before* it fetches them, and deciding twice is how the column list
// and the fetched list drifted apart.
export function canReadContiguously(
  array: ZarrArray<DataType, FetchStore>,
  numSamples: number,
  ploidy: number,
) {
  const [variantsPerChunk, samplesPerChunk, ploidyPerChunk] = array.chunks
  return (
    variantsPerChunk !== undefined &&
    samplesPerChunk !== undefined &&
    ploidyPerChunk !== undefined &&
    // more than one chunk across samples or ploidy and a variant's calls are
    // no longer contiguous within any single chunk
    samplesPerChunk >= numSamples &&
    ploidyPerChunk >= ploidy
  )
}

export async function readContiguousRows(
  array: ZarrArray<DataType, FetchStore>,
  run: RowRun,
  numSamples: number,
  ploidy: number,
): Promise<IntegerArray | undefined> {
  const [variantsPerChunk] = array.chunks
  if (variantsPerChunk === undefined) {
    return undefined
  }
  const rowStride = numSamples * ploidy
  const firstChunk = Math.floor(run.start / variantsPerChunk)
  const lastChunk = Math.floor((run.end - 1) / variantsPerChunk)
  const decoded = await Promise.all(
    Array.from({ length: lastChunk - firstChunk + 1 }, (_, i) =>
      array.getChunk([firstChunk + i, 0, 0]),
    ),
  )
  const out = allocate(decoded[0], (run.end - run.start) * rowStride)
  if (!out) {
    return undefined
  }
  for (const [i, chunk] of decoded.entries()) {
    const data = chunk.data
    if (!isIntegerArray(data)) {
      return undefined
    }
    const chunkFirstRow = (firstChunk + i) * variantsPerChunk
    const from = Math.max(run.start, chunkFirstRow)
    const to = Math.min(run.end, chunkFirstRow + variantsPerChunk)
    out.set(
      data.subarray(
        (from - chunkFirstRow) * rowStride,
        (to - chunkFirstRow) * rowStride,
      ),
      (from - run.start) * rowStride,
    )
  }
  return out
}

function isIntegerArray(data: Chunk<DataType>['data']): data is IntegerArray {
  return (
    data instanceof Int8Array ||
    data instanceof Int16Array ||
    data instanceof Int32Array
  )
}

// Match the store's own integer width rather than widening everything to
// int32: on a 2504-sample cohort that would quadruple the slab for nothing.
function allocate(chunk: Chunk<DataType> | undefined, length: number) {
  const data = chunk?.data
  return data instanceof Int8Array
    ? new Int8Array(length)
    : data instanceof Int16Array
      ? new Int16Array(length)
      : data instanceof Int32Array
        ? new Int32Array(length)
        : undefined
}
