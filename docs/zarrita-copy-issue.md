<!--
Draft note for zarrita (https://github.com/manzt/zarrita.js), not yet filed.
Kept in this repo because it is the reason src/VcfZarrAdapter/readRows.ts
exists — delete both if an upstream change makes the workaround unnecessary.

To file it, paste from the `#` heading down. The reproducer block below is
verified to run verbatim against zarrita 0.7.3.
-->

# `get()` copies row by row when the trailing dimensions are taken whole

Hello, and thanks for zarrita — it made a browser-side reader for a genomics
format straightforward to write.

While profiling it I noticed that reading a slab out of a 3D array spends most
of its time copying rather than decoding, and I wanted to check whether that's
expected or whether I should be reaching for a different API.

The pattern is slicing the first axis and taking the rest whole —
`get(arr, [slice(a, b), null, null])`. In our case the array is
`(rows, 2504, 2)`; the same shape as `(y, x, channel)` in imaging, if that's a
more familiar way to picture it.

The result is `rows × 2504` separate 2-element `set` calls. Since every axis
after the first is taken whole, the values are one unbroken run in both the
source chunk and the destination, so in principle it could be a single `set`
per chunk.

## Numbers

An in-memory store with the `bytes` codec only, so nothing is decompressed and
the timing is purely the copy. Reading 1375 rows of a `(4000, 2504, 2)` int8
array:

```
zarr.get                          1.2-1.9 s
getChunk + subarray/set by hand    3-4 ms
```

5 runs, node 24.13, output verified identical.

Two caveats on that ratio, because it is the best case rather than a typical
one:

- The chunk shape is `[1000, 2504, 2]`, so the middle axis is one whole chunk.
  Split it and a row's values are no longer contiguous inside a single chunk,
  and the gain shrinks accordingly. (That shape isn't contrived — it's what our
  writer produces by default — but it is the favourable end.)
- With real compression in the mix the copy isn't 100% of the time any more. In
  the actual reader, with blosc/zstd over the same data, one query went from
  1493 ms to 61 ms — so the copy still outweighed decompression, but by roughly
  23:1 rather than 400:1.

## Reproducer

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
// chunk bytes written straight in, to keep the write path out of the timing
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

## Where it comes from

As far as I can tell, `setFromChunkBinary` in
`packages/zarrita/src/indexing/ops.ts` recurses a dimension at a time, and the
contiguous fast path is reachable only at the innermost level:

```js
if (projs.length === 0) {
  // NB: we have a contiguous block of memory
  // so we can just copy over all the data at once.
  if (step === 1 && sstep === 1 && dstride === 1 && sstride === 1) { ... }
}
```

So when every axis after the first is taken whole with step 1, the region is
contiguous at the outer level too — but the recursion has already split it into
`rows × 2504` pieces before that check gets a chance to run.

## One possible approach

Count, from the innermost dimension outward, how many trailing dimensions are
full, step-1 and contiguous in both `src` and `dest`, then copy that whole span
with a single `set` at the outermost such level rather than recursing into it.

I may well be missing something — the `proj.from === null` / `proj.to === null`
integer-indexing cases look like they'd need care, and you'd know better than me
whether there's a reason the current shape is preferable. Happy to put a PR
together if the idea seems worth pursuing, or to just keep using `getChunk` on
our side if you'd rather leave `get` as is; either is completely fine.

## Version

zarrita 0.7.3 (current `latest`). The same structure looked to be present on
`main` when I checked, so I don't think it's already addressed. Possibly related
to #324, though that's about decode rather than the copy afterwards.

## What we're doing meanwhile

`Array.getChunk()` plus a manual `subarray`/`set` per chunk when the trailing
axes are taken whole, falling back to `get()` otherwise:
[readRows.ts](https://github.com/cmdcolin/jbrowse-plugin-vcf-zarr/blob/main/src/VcfZarrAdapter/readRows.ts).
That works fine, so there's nothing blocking on our end — mostly filing this in
case the general case is worth improving for others.
