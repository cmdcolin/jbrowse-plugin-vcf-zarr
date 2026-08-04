<!--
Record of what we reported to zarrita (https://github.com/manzt/zarrita.js),
kept here because it is the reason src/VcfZarrAdapter/readRows.ts exists.
Delete both once a zarrita release carries the fix and the peer range moves.
-->

# The slow copy, and what came of it

## What we're reading

[VCF Zarr](https://github.com/sgkit-dev/vcf-zarr-spec) stores genetic variation
as plain numbers. Its main array, `call_genotype`, is
`(variants, samples, ploidy)`: one row per variant, and every row holds two
numbers for each person, because we each carry two copies of a chromosome. On
the 1000 Genomes data that's 2504 people, so a single row is 5008 numbers and
the array is millions of rows tall.

Drawing one screen of a genome browser means asking for every variant in a
window of the chromosome. The variants are in position order, so a window is a
run of consecutive rows, and working out which run only needs a separate, much
smaller array of positions. By the time we reach `call_genotype` the question is
just "these rows, everybody in them":

```js
get(arr, [slice(firstRow, lastRow), null, null])
```

`firstRow` and `lastRow` are row numbers in the array, not coordinates on the
chromosome.

## What happened

Rows are stored one after another, and we want the whole of each row, so the
numbers we asked for sit in one unbroken run inside the stored block. Copying
them out could be a single operation per block.

Instead each person's two numbers were copied separately — millions of tiny
copies for one screenful. `setFromChunkBinary` worked through the selection one
dimension at a time and only asked "is this a contiguous block I can copy in one
go?" at the innermost dimension, by which point the run had been chopped into
pieces.

## Where it went

Three pull requests, all open:

- **[#443](https://github.com/manzt/zarrita.js/pull/443)** — the copy itself.
  Walk the dimensions from the innermost outward while each stride is the
  product of the lengths inside it, then copy the whole span at once.
- **[#444](https://github.com/manzt/zarrita.js/pull/444)** — writing to an
  array with a transpose `order` stored garbage, or a zero-byte block, unless
  the order happened to be its own inverse.
- **[#445](https://github.com/manzt/zarrita.js/pull/445)** — an integer index
  into a transposed array read and wrote the wrong element.

The two transpose bugs turned up while checking the first one didn't break
anything. Neither affects us: `vcf2zarr` writes C-ordered arrays.

## Numbers

node 24.13, local disk, six runs with the first discarded, output verified
identical.

| reading a 40 kb window of 1000 Genomes chr22 | median  |
| -------------------------------------------- | ------- |
| before                                       | 7126 ms |
| after                                        | 116 ms  |

That is 5345 rows × 2504 samples × 2, so 27 million numbers, through
blosc/zstd — decompression is most of the 116 ms. On an uncompressed array,
where the copy is all there is, 1592 ms drops to 5 ms.

For comparison, [`readRows.ts`](../src/VcfZarrAdapter/readRows.ts) — our own way
around this, which reads only the runs it needs rather than the whole span —
took the same screenful from 1493 ms to 61 ms. It stays until a zarrita release
carries #443.

The harnesses, and the two commands that build the 1000 Genomes store, are at
<https://github.com/cmdcolin/zarrita.js/tree/bench-contiguous-copy/packages/zarrita/__tests__/bench>.

## Reproducer

No genomics and no compression — an in-memory array of the same shape, so the
timing is only the copy.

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
