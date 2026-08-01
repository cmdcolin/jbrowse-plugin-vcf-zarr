# jbrowse-plugin-vcf-zarr

Reads a [VCF Zarr](https://github.com/sgkit-dev/vcf-zarr-spec) store — the
columnar encoding of the VCF data model that
[bio2zarr](https://sgkit-dev.github.io/bio2zarr/)'s `vcf2zarr` writes — into a
JBrowse 2 `VariantTrack`, including
[`LinearMultiSampleVariantDisplay`](https://jbrowse.org/jb2/docs/user_guides/variant_track).

![The 1000 Genomes genotype matrix for 2504 samples over a 40 kb window of chromosome 22, one row per sample, clustered so a dendrogram runs down the left edge and shared haplotypes line up into solid vertical blue bands against grey reference](img/vcf_zarr_1kg.png)

All 2504 samples of 1000 Genomes phase 3 over 40 kb of chr22, read from a
`.vcz` store and clustered by genotype (`runClustering: true`), so samples
carrying the same haplotype sort together and the blocks become legible rather
than salt-and-pepper. The clustering is the display's own RPC reading back
through this adapter — nothing about it is Zarr-specific.

## Why

Genotypes live in a `(variants, samples, ploidy)` array chunked on both axes,
so one chunk holds every sample's calls for a span of variants. A screenful of
a 2504-sample cohort is one `call_genotype` chunk — int8 allele indices under
blosc/zstd with a bitshuffle filter, which on this cohort is 5.0 MB of matrix
in 45 KB — and nothing is parsed out of text, because there is no text.

## What it actually costs

Measured, not asserted. The same 40 kb window of chr22, the same 2504 samples,
the same 1375 records and 3,443,000 genotype cells, rendering a
pixel-identical matrix in the same display (23 differing pixels out of 726,000,
all of them the track's own name in the header).

**Over the wire** — this is the clear win, and it is reproducible:

|                   | requests | bytes     |
| ----------------- | -------- | --------- |
| `VcfTabixAdapter` | 5        | 1,793 KiB |
| `VcfZarrAdapter`  | 80       | 318 KiB   |

**5.6x fewer bytes, 16x the requests.** A tabix read pulls whole BGZF blocks of
VCF _text_, every one of the 2504 genotype columns of every line included. The
Zarr read pulls int8 that is already the shape the display wants. The request
count is inherent — each column of each variants-chunk is its own object — and
on HTTP/2 they multiplex over one connection, so it is closer to one round trip
than to 80. Two things cut it further, both store-side: see
[writing a store](#writing-a-store) and the `infoFields` slot.

**CPU** — here tabix is still ahead. Median of 5, warm local storage, so
transfer is free for both and this is purely the work of turning stored bytes
into what the display asks for:

|                     | fetch + decode | genotype access | total  |
| ------------------- | -------------- | --------------- | ------ |
| `tabix + @gmod/vcf` | 34 ms          | 563 ms          | 598 ms |
| `VcfZarrAdapter`    | 61 ms          | 688 ms          | 749 ms |

Most of both columns is the same thing: the multi-sample display asks each
feature for a `Record<sampleName, genotype>`, and 1375 x 2504 property
insertions cost what they cost no matter where the calls came from. @gmod/vcf
is very good at this, and defers all of it until asked, which is why its
fetch+decode is so small.

**End to end in the browser** the two are indistinguishable. Painting 3.4M
cells dominates, and run-to-run spread (±30% under software rendering) is
several times any adapter difference. Ratios across HTTP/2 and HTTP/1.1 at 0,
25 and 75 ms RTT ranged from 0.65x to 1.66x with no pattern.

So: **use this for the bytes, not for the speed.** It is the right choice when
the store is remote and large, or when the same store also has to serve
analysis; it is not a drop-in speedup for a local tabix file.

### The one real speedup found along the way

The first working version took **1493 ms** in fetch+decode where it now takes
61 ms. zarrita's generic copy walks a selection dimension by dimension and only
coalesces the innermost one, so `zarr.get(arr, [rows, null, null])` on a
`(variants, samples, ploidy)` array performs `rows x samples` separate
**two-byte** copies — 3.4 million of them here. But a read that takes every
sample and both haplotypes is a contiguous span of the chunk, so it can be one
`set` per chunk. That is [`readRows.ts`](src/VcfZarrAdapter/readRows.ts), which
falls back to zarrita's general path for any store whose chunking does not have
that shape.

The same pattern shows up on plain zarrita with no compression and no genomics
involved, where it is the whole cost (1.2-1.9 s against 3-4 ms for identical
bytes — though that chunk shape is the favourable end of it). Written up with a
standalone reproducer in
[docs/zarrita-copy-issue.md](docs/zarrita-copy-issue.md) to raise with
[zarrita.js](https://github.com/manzt/zarrita.js); `getChunk` is a supported
API, so `readRows.ts` is fine to keep either way.

A second fix in the same pass: `region_index` matches were being collapsed to a
`firstChunk..lastChunk` span, and one 151 kb `<CN2>` early in chr22 matches
every query for 151 kb afterwards — so a query out at 20.1 Mb pulled chunks 0
through 4 when only 0, 3 and 4 held an overlapping record.

### Reproducing

The committed fixture is 40 variants, far too small to measure. Build the
full-size pair and point the benchmark at it:

```bash
bcftools view -r 22:20000000-21500000 -Oz -o chr22_sub.vcf.gz \
  https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/release/20130502/ALL.chr22.phase3_shapeit2_mvncall_integrated_v5b.20130502.genotypes.vcf.gz
bcftools index -t chr22_sub.vcf.gz
vcf2zarr convert --zarr-format 3 chr22_sub.vcf.gz kg_chr22.vcz
python -c "import zarr; zarr.consolidate_metadata('kg_chr22.vcz')"

VCZ_BENCH_DIR=$PWD pnpm exec vitest run bench
```

Without `VCZ_BENCH_DIR` the benchmark skips.

## Install

In **beta**: not on npm and not in the
[plugin store](https://jbrowse.org/jb2/docs/user_guides/plugin_store) yet (see
[configuring plugins](https://jbrowse.org/jb2/docs/config_guides/plugins)).

```json
{
  "plugins": [
    {
      "name": "VcfZarr",
      "url": "https://jbrowse.org/demos/vcf-zarr/jbrowse-plugin-vcf-zarr.umd.production.min.js"
    }
  ],
  "tracks": [
    {
      "type": "VariantTrack",
      "trackId": "1kg_chr22",
      "name": "1000 Genomes chr22",
      "assemblyNames": ["hg19"],
      "adapter": {
        "type": "VcfZarrAdapter",
        "uri": "https://example.com/1kg_chr22.vcz",
        "infoFields": ["AF", "SVTYPE"]
      }
    }
  ]
}
```

Sample names, contigs and filter ids come from the store's own arrays, so the
config is the location plus whichever INFO fields a track needs.

### `infoFields`

Empty by default. Each INFO field is a separate array, so each named field is
another request per chunk — the columnar layout that makes genotypes cheap is
what makes "read every INFO field" expensive. Name only the ones a track
actually colors, filters or labels by (`SVTYPE` for color-by-SV-type, `ANN` or
`CSQ` for consequence impact). A field the store does not have is skipped
rather than failing the query.

## Writing a store

```bash
pip install 'bio2zarr[vcf]'
vcf2zarr convert --zarr-format 3 input.vcf.gz output.vcz
python -c "import zarr; zarr.consolidate_metadata('output.vcz')"
```

That last line is optional but worth it. Without it, opening the store is one
`zarr.json` per array: 17 requests before any data. `consolidate_metadata()`
collapses them into the root document, and the adapter uses it when present,
falling back for one extra read when absent. It is worth 16 of the requests in
the table above.

## Requirements and limits

- **`region_index` is required.** It is what turns a locus into chunk
  arithmetic; `vcf2zarr` writes one by default. A store without it is rejected
  with a message saying so, rather than falling back to a binary search whose
  every probe is a chunk download.
- **`variant_length` (BCF `rlen`) gives the feature's span**, so symbolic
  alleles get their `INFO.END`/`SVLEN` extent without the adapter re-deriving
  it.
- **A genuine INFO integer of -1 or -2 is unrepresentable.** The spec reserves
  those as the missing and fill sentinels for int arrays, and this reader
  follows it.
- **The location must be an HTTP(S) URI.** A Zarr store is a directory of chunk
  objects; there is no single-file form to open locally.

## Codecs

Ships zarrita's own codecs (`bytes`, `gzip`, `zlib`, `transpose`, `vlen-utf8`,
`crc32c`) plus numcodecs' `blosc`, and stubs `lz4` and standalone `zstd` with a
throw naming the codec.

`blosc` has to be in the bundle — it is what `vcf2zarr` writes by default, so
stubbing it would leave the adapter unable to read any store produced the
normal way. Its wasm is most of the ~600 KB minified / ~230 KB gzipped this
plugin costs at page load. That is the reason this is its own plugin rather
than a second adapter inside
[jbrowse-plugin-zarr](https://github.com/cmdcolin/jbrowse-plugin-zarr): the
signal-matrix adapter there stays at 52 KB, and only a config that actually
loads a VCF Zarr track pays for blosc.

## Develop

```bash
pnpm install
pnpm test          # vitest, against a real vcf2zarr fixture in test/data
                   # (the benchmark skips unless VCZ_BENCH_DIR is set)
pnpm start         # esbuild watch, serves dist/out.js on :9000
pnpm build         # dist/jbrowse-plugin-vcf-zarr.umd.production.min.js
```

`test/data/1kg_chr22_tiny.vcz` is 40 records x 8 samples of 1000 Genomes phase
3 chr22, written by `vcf2zarr` with `--zarr-format 3 -l 15` so the records land
in three chunks and a query has to pick among them. It is a real store, not a
hand-written one, so the tests exercise the codecs the format actually uses;
the expected genotypes in them are `bcftools` output over the same records
(`test/data/1kg_chr22_tiny.vcf.gz`).

## Publish

```bash
pnpm betabuild     # lint, typecheck, test, build, upload, invalidate, verify
```

Pushes to `s3://jbrowse.org/demos/vcf-zarr/`, which is what the config URL
above serves. The script re-downloads the entry point through CloudFront
afterwards and fails if it does not match what was just built. jbrowse.org is
behind a CDN, and an upload the edge keeps shadowing looks exactly like a
successful publish otherwise.
