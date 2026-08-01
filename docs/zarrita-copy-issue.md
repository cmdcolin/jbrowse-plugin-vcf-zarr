<!--
Draft bug report for zarrita (https://github.com/manzt/zarrita.js), not yet
filed. Kept in this repo because it is the reason src/VcfZarrAdapter/readRows.ts
exists — delete both once an upstream fix ships and the peer range can move.

To file it, paste from the `#` heading down. The reproducer block below is
verified to run verbatim against zarrita 0.7.3.
-->

# `get()` does not coalesce trailing whole dimensions, making slab reads ~400x slower than necessary

Slicing the outermost dimension of an N-d array while taking the trailing
dimensions whole — `get(arr, [slice(a, b), null, null])` — copies
`rows × dim1` separate `dim2`-element blocks rather than one contiguous block
per chunk. On a `(4000, 2504, 2)` int8 array that is 3.4M two-byte `set` calls,
each allocating a `subarray` view.

Reading 1375 rows takes **1.2-1.9 s**, against **3-4 ms** for the same bytes
assembled by hand from `getChunk` (5 runs, node 24.13, output verified
identical).

## Reproducer

Plain zarrita, in-memory store, `bytes` codec only — no compression, no network,
so the timing is purely the copy.

```js
import * as zarr from 'zarrita'

const SHAPE = [4000, 2504, 2]
const CHUNKS = [1000, 2504, 2]
const ROWS = 1375

const store = new Map()
const backing = {
  get: async k => store.get(k),
  set: async (k, v) => store.set(k, v),
}
const arr = await zarr.create(backing, {
  shape: SHAPE,
  chunkShape: CHUNKS,
  dtype: 'int8',
  codecs: [{ name: 'bytes' }],
})
for (let c = 0; c < SHAPE[0] / CHUNKS[0]; c++) {
  store.set(
    `/c/${c}/0/0`,
    new Uint8Array(CHUNKS[0] * CHUNKS[1] * CHUNKS[2]).fill(c + 1),
  )
}

const time = async (label, fn) => {
  await fn()
  const t = performance.now()
  const out = await fn()
  console.log(`${label} ${(performance.now() - t).toFixed(0)} ms`)
  return out
}

const viaGet = await time('zarr.get   ', () =>
  zarr.get(arr, [zarr.slice(0, ROWS), null, null]),
)

const viaChunk = await time('by hand    ', async () => {
  const rowStride = SHAPE[1] * SHAPE[2]
  const out = new Int8Array(ROWS * rowStride)
  for (let c = 0; c <= Math.floor((ROWS - 1) / CHUNKS[0]); c++) {
    const chunk = await arr.getChunk([c, 0, 0])
    const from = c * CHUNKS[0]
    const to = Math.min(ROWS, from + CHUNKS[0])
    out.set(chunk.data.subarray(0, (to - from) * rowStride), from * rowStride)
  }
  return out
})
```

```
zarr.get    1469 ms
by hand        4 ms
```

Output is identical (the snippet above asserts it if you add the comparison).

## Cause

`setFromChunkBinary` in `packages/zarrita/src/indexing/ops.ts` recurses one
dimension at a time and only takes its contiguous fast path at the innermost
level:

```js
if (projs.length === 0) {
  // NB: we have a contiguous block of memory
  // so we can just copy over all the data at once.
  if (step === 1 && sstep === 1 && dstride === 1 && sstride === 1) { ... }
}
```

So the "contiguous block" observation is only ever applied to the last
dimension. When dimensions 1..n are taken whole with step 1, the entire
`rows × dim1 × dim2` region is contiguous in both source and destination and
could be a single `set`, but the recursion has already split it into
`rows × dim1` pieces before reaching the check.

## Suggested fix

Walk the projections from the innermost outward and count how many trailing
dimensions are full, step-1, and C-contiguous in both `src` and `dest`. Copy
that whole span in one `set` at the outermost such level, instead of recursing
into it. For the case above that is one `set` per chunk.

This is worth generalising rather than special-casing: "slice the first axis,
take the rest whole" is the normal read shape for image tiles `(y, x, channel)`,
time series, and genomics matrices.

## Version

Reproduced on zarrita 0.7.3 (current `latest`). The same structure is present on
`main`, so it does not appear to be fixed in an unreleased version. Possibly
adjacent to #324, but distinct — this is CPU in the copy after decoding, not the
decode itself.

## Workaround

`Array.getChunk()` plus a manual `subarray`/`set` per chunk, for the specific
case where trailing dimensions are taken whole and fit in one chunk, falling
back to `get()` otherwise:
[readRows.ts](https://github.com/cmdcolin/jbrowse-plugin-vcf-zarr/blob/main/src/VcfZarrAdapter/readRows.ts).
In situ (reading genotypes out of a VCF Zarr store, so blosc decode is also in
the measurement and the copy is not the only cost) that took one query from
1493 ms to 61 ms.

Happy to open a PR for the coalescing if the approach above looks right.
