# jbrowse-plugin-vcf-zarr

Reads a [VCF Zarr](https://github.com/sgkit-dev/vcf-zarr-spec) store — the
columnar encoding of the VCF data model that
[bio2zarr](https://sgkit-dev.github.io/bio2zarr/)'s `vcf2zarr` writes — into a
JBrowse 2 `VariantTrack`, including
[`LinearMultiSampleVariantDisplay`](https://jbrowse.org/jb2/docs/user_guides/variant_track).

![The 1000 Genomes genotype matrix for 2504 samples over a 40 kb window of chromosome 22, one row per sample, heterozygous and homozygous alt calls in blue against grey reference](img/vcf_zarr_1kg.png)

All 2504 samples of 1000 Genomes phase 3 over 40 kb of chr22, read from a
`.vcz` store. The one long horizontal line is a 151 kb `<CN2>` that starts
before the window and is found from its far end through the store's
`region_index`.

## Why

Genotypes live in a `(variants, samples, ploidy)` array chunked on both axes,
so one chunk holds every sample's calls for a span of variants. A screenful of
a 2504-sample cohort is one `call_genotype` chunk — int8 allele indices under
blosc/zstd with a bitshuffle filter, which on this cohort is 5.0 MB of matrix
in 45 KB — and nothing is parsed out of text, because there is no text.

Same 40 kb window, same 2504 samples, same display, both tracks rendering a
pixel-identical genotype matrix (23 differing pixels out of 726,000, all of
them the track's own name):

|                   | requests | bytes     |
| ----------------- | -------- | --------- |
| `VcfTabixAdapter` | 5        | 1,793 KiB |
| `VcfZarrAdapter`  | 77       | 359 KiB   |

**5x fewer bytes.** A tabix read pulls whole BGZF blocks of VCF _text_ and then
parses 2504 colon-separated genotype columns out of each line. Here the
genotype strings are rebuilt from a dozen interned values, and the adapter
offers the `processGenotypes` fast path the variant displays prefer, so the
per-cell work is lower too.

**15x the requests**, and that is inherent: each column of each variants-chunk
is its own object. On HTTP/2 they multiplex over one connection, so the
wall-clock cost is closer to one round trip than to 77. Over a high-latency
HTTP/1.1 link it is not, and tabix wins. Two things cut the count, both
store-side — see [writing a store](#writing-a-store) and the `infoFields` slot.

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
falling back for one extra read when absent. It is the 16 requests between the
93 the measurement above started at and the 77 it ended at.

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
