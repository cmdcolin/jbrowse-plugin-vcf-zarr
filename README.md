# jbrowse-plugin-vcf-zarr

Look at a [VCF Zarr](https://github.com/sgkit-dev/vcf-zarr-spec) store in a
genome browser, without converting it back to a VCF first.

VCF Zarr is the storage format that [bio2zarr](https://sgkit-dev.github.io/bio2zarr/)'s
`vcf2zarr` produces: the same information as a VCF, but stored as columns of
numbers instead of lines of text. This plugin teaches
[JBrowse 2](https://jbrowse.org/jb2/) to read those stores directly, so the
store your analysis pipeline already uses is also the thing you can scroll
through and look at.

![A grid 2504 rows tall showing every 1000 Genomes sample's genotypes across 40,000 bases of chromosome 22. Grey means the sample matches the reference; blue marks mean it carries a variant. Samples have been sorted by similarity, so the blue marks line up into clean vertical bands, and a tree showing that sorting runs down the left edge.](img/vcf_zarr_1kg.png)

Every one of the 2504 people in 1000 Genomes phase 3, across 40 kb of
chromosome 22, read straight from a `.vcz` store. Grey is "same as the
reference", blue is "carries a variant". The rows have been sorted so that
people with similar genotypes end up next to each other — that's what turns the
speckle into stripes, and the tree on the left is the sorting.

## Is it faster than a plain VCF?

Not really, and it's worth saying so plainly. We measured it against JBrowse's
normal indexed-VCF reader, on the same variants, drawing the same picture.

**It downloads a lot less.** Roughly 5x less, for the view above:

|                       | data downloaded | number of requests |
| --------------------- | --------------- | ------------------ |
| indexed VCF (`.vcf.gz`) | 1,793 KiB       | 5                  |
| VCF Zarr (`.vcz`)     | 318 KiB         | 80                 |

An indexed VCF has to send whole compressed blocks of *text*, including all
2504 genotype fields written out on every line. The Zarr store sends small
numbers instead. The catch is that it takes many more requests to do it,
because each column and each block of variants is a separate file. Modern web
servers send those down one connection in parallel, so it's usually closer to
one round trip than to eighty — but on a slow or old connection it will hurt.

**It doesn't use less processor time.** Reading from disk with no network in the
way, so this is purely the work of turning stored data into something drawable:

|                       | reading the data | building genotypes | total  |
| --------------------- | ---------------- | ------------------ | ------ |
| indexed VCF           | 34 ms            | 563 ms             | 598 ms |
| VCF Zarr              | 61 ms            | 688 ms             | 749 ms |

Most of that, for both, is the second column — assembling 1375 variants ×
2504 samples worth of genotype labels. That work is the same whichever format
it came from, and the VCF reader is very good at it.

**On screen you can't tell them apart.** Drawing 3.4 million little marks takes
far longer than fetching them, and swamps the difference. Timed across fast and
slow connections, neither format reliably won.

So: **choose this for the bandwidth, and for keeping one copy of your data —
not for speed.** It's a good fit when the store lives on remote storage, when
it's large, or when the same store also has to serve analysis. It won't make a
local VCF feel faster.

## Try it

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

Sample names, chromosome names and filter names all come out of the store
itself, so the only thing you have to tell it is where the store is. See
[configuring plugins](https://jbrowse.org/jb2/docs/config_guides/plugins) if
that snippet needs context. Still in beta: not on npm or in the plugin store
yet, but the bundle above is hosted and works today.

### `infoFields`

Which INFO fields to read, named without the `variant_` prefix the store gives
them. Empty by default, because every INFO field is stored as its own separate
array and so costs another request — the same layout that makes genotypes cheap
makes "read everything" expensive. List only the ones a track actually needs
(`SVTYPE` to color by structural-variant type, `ANN` or `CSQ` for consequence
severity). Naming a field the store doesn't have is harmless.

## Making a store

```bash
pip install 'bio2zarr[vcf]'
vcf2zarr convert --zarr-format 3 input.vcf.gz output.vcz
python -c "import zarr; zarr.consolidate_metadata('output.vcz')"
```

That third line is optional but recommended for anything served over the web.
Without it, simply opening the store costs one small request per array — 17
before any actual data arrives. Consolidating folds them into a single file at
the top. The plugin uses it when it's there and works fine when it isn't.

## What it needs from a store

- **A `region_index`.** This is the small table that says which block of
  variants covers which stretch of the genome. It's what makes "show me
  chr22:20,100,000-20,140,000" answerable by arithmetic instead of by
  searching. `vcf2zarr` writes one by default; a store without one is refused
  with a message explaining why.
- **An `http://` or `https://` address.** A Zarr store is a folder of many
  files rather than one file, so there's nothing to hand to a file picker.
- Everything else is optional. Missing IDs, quality scores or filters just mean
  those fields are blank, and a sites-only store with no genotypes at all still
  displays.

Two known limitations, both inherited from the format rather than chosen here:

- An INFO integer that is genuinely -1 or -2 can't be represented, because the
  spec reserves those two values to mean "missing" and "not applicable".
- `call_genotype` declares its default value as 0, and 0 means the reference
  allele — so if a block of genotypes were ever missing from a store, it would
  read as everybody matching the reference rather than as "no data". In
  practice `vcf2zarr` always writes every block.

## Notes that might be useful to the spec authors

Things we ran into that aren't bugs in the spec, but that a reader has to know,
and that might be worth writing down somewhere:

- **One long variant makes its whole block look relevant everywhere it
  reaches.** `region_index` records the furthest-right end of anything in each
  block. A single 151 kb `<CN2>` near the start of chr22 means that block
  matches every query for the next 151 kb. That's correct and necessary, but a
  reader that treats matches as "first matching block through last matching
  block" will drag in every block in between for nothing. Ours did, at first.
- **Consolidated metadata matters much more over a network than locally.** 17
  requests before the first byte of data is a real cost in a browser. It might
  be worth `vcf2zarr` writing it by default, or mentioning it in the docs for
  anyone serving stores over HTTP.
- **Per-column, per-block requests add up.** Eighty requests for one screenful
  is fine on HTTP/2 and unpleasant otherwise. Zarr v3 sharding would collapse
  many of those into one file, and would help web readers a lot.
- **The default of putting every sample in one block is exactly right for
  browsing**, and lets a reader grab a slab of genotypes as one contiguous
  copy. Worth knowing that it's load-bearing for performance, not just tidy.

## Details, for the curious

<details>
<summary>How a region query works</summary>

Two passes. First it reads only the three narrow columns that say where each
variant is (position, chromosome, length) for the blocks `region_index`
flagged, and works out exactly which rows overlap the region you asked for.
Then it reads every other column — genotypes included — for just those rows.

The extra round trip pays for itself many times over, because the cost of
pulling rows out of a decompressed block scales with how many rows you ask for.
Narrowing from "whole blocks" to "the rows that actually overlap" took one query
from 2.6 seconds to 0.75.

</details>

<details>
<summary>A slow copy in the Zarr library, and the way around it</summary>

Most of that 2.6 seconds turned out not to be decompression at all. The
JavaScript Zarr library copies a slice out of a decompressed block one
dimension at a time, and only combines the innermost one into a single bulk
copy — so pulling 1375 variants × 2504 samples of genotypes performed 3.4
million tiny two-byte copies.

Because a read that takes *every* sample and *both* haplotypes is one unbroken
run of memory, it can be a single copy per block instead. That's
[`readRows.ts`](src/VcfZarrAdapter/readRows.ts), and it took that part from
1493 ms to 61 ms. It falls back to the library's normal path for any store
whose blocks aren't shaped that way.

The same slowdown shows up on the plain library with no compression and no
genomics involved. Written up with a self-contained example in
[docs/zarrita-copy-issue.md](docs/zarrita-copy-issue.md) to raise with
[zarrita.js](https://github.com/manzt/zarrita.js).

</details>

<details>
<summary>Why this is a separate plugin from jbrowse-plugin-zarr</summary>

`vcf2zarr` compresses with blosc, so the blosc decompressor has to ship in the
browser bundle. It's about 600 KB (230 KB compressed), and a JBrowse plugin is
downloaded when the page loads. Keeping this separate from
[jbrowse-plugin-zarr](https://github.com/cmdcolin/jbrowse-plugin-zarr) means
only pages that actually open a VCF Zarr track pay for it; that plugin stays at
52 KB.

</details>

## Development

```bash
pnpm install
pnpm test          # runs against a real vcf2zarr store in test/data
pnpm start         # watch build, serves on :9000
pnpm build         # production bundle
```

`test/data/1kg_chr22_tiny.vcz` is 40 variants × 8 samples of real 1000 Genomes
data, converted by `vcf2zarr` rather than hand-written, so the tests exercise
the real compression. Expected genotypes come from `bcftools` run over the same
records (`test/data/1kg_chr22_tiny.vcf.gz`). A second copy of the same data
(`..._split.vcz`) is chunked differently on purpose, to cover the code path
large cohorts take.

### Reproducing the measurements

The bundled test data is far too small to time. Build a full-size pair:

```bash
bcftools view -r 22:20000000-21500000 -Oz -o chr22_sub.vcf.gz \
  https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/release/20130502/ALL.chr22.phase3_shapeit2_mvncall_integrated_v5b.20130502.genotypes.vcf.gz
bcftools index -t chr22_sub.vcf.gz
vcf2zarr convert --zarr-format 3 chr22_sub.vcf.gz kg_chr22.vcz
python -c "import zarr; zarr.consolidate_metadata('kg_chr22.vcz')"

VCZ_BENCH_DIR=$PWD pnpm exec vitest run bench
```

The benchmark skips itself when `VCZ_BENCH_DIR` isn't set.

## Publishing

```bash
pnpm betabuild     # checks, builds, uploads, invalidates the CDN, verifies
```

Publishes to `s3://jbrowse.org/demos/vcf-zarr/`, which is what the URL in the
config above serves. It re-downloads the result through the CDN afterwards and
fails if it doesn't match what was just built — an upload that the CDN edge
keeps shadowing otherwise looks exactly like a successful one.
