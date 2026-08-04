# jbrowse-plugin-vcf-zarr

Point [JBrowse 2](https://jbrowse.org/jb2/) at a
[VCF Zarr](https://github.com/sgkit-dev/vcf-zarr-spec) store and browse it, with
no conversion back to VCF.

- **Faster than an indexed VCF?** No — about the same, and slightly slower on
  processor time.
- **But it downloads about 5x less**, because it sends numbers rather than text.
- **Worth it when** the store is remote or large, or when the same store also
  feeds your analysis and you'd rather not keep a second copy.

VCF Zarr is the format [bio2zarr](https://sgkit-dev.github.io/bio2zarr/)'s
`vcf2zarr` produces: the same information as a VCF, stored as columns of numbers
instead of lines of text.

![A grid 2504 rows tall showing every 1000 Genomes sample's genotypes across 40,000 bases of chromosome 22. Grey means the sample matches the reference; blue marks mean it carries a variant. Samples have been sorted by similarity, so the blue marks line up into clean vertical bands, and a tree showing that sorting runs down the left edge.](img/vcf_zarr_1kg.png)

All 2504 people in 1000 Genomes phase 3 across 40 kb of chromosome 22. Grey
matches the reference, blue carries a variant. Rows are sorted so similar
samples sit together — that's what turns speckle into stripes.

## Is it faster than a plain VCF?

Not really, and it's worth saying so plainly. We measured against JBrowse's
normal indexed-VCF reader, on the same variants, drawing the same picture.

**It downloads about 5x less:**

|                         | downloaded | requests |
| ----------------------- | ---------- | -------- |
| indexed VCF (`.vcf.gz`) | 1.8 MB     | 5        |
| VCF Zarr (`.vcz`)       | 0.3 MB     | 80       |

An indexed VCF sends whole compressed blocks of _text_, with all 2504 genotype
fields spelled out on every line. The Zarr store sends small numbers instead.
The catch is the request count: each column and each block of variants is a
separate file. Modern servers fetch those in parallel down one connection, so
it's usually closer to one round trip than eighty — but on a slow or old
connection it will hurt.

**It isn't faster.** Reading from local disk, no network involved, the VCF
reader took 598 ms and this took 749 ms. Most of that time in both cases is
assembling genotype labels for 1375 variants × 2504 samples, which is the same
work whichever format they came from.

**On screen you can't tell them apart.** Drawing 3.4 million marks takes far
longer than fetching them. Timed across fast and slow connections, neither
format reliably won.

So: **choose this for the bandwidth and for keeping one copy of your data, not
for speed.** It won't make a local VCF feel faster.

## Notes that might be useful to the spec authors

Things we hit that aren't bugs in the spec, but that a reader has to know:

- **One long variant makes its whole block look relevant everywhere it
  reaches.** `region_index` records the furthest-right end of anything in each
  block. A single 151 kb `<CN2>` near the start of chr22 means that block
  matches every query for the next 151 kb. Correct and necessary — but a reader
  that treats matches as "first matching block through last matching block"
  drags in every block between them for nothing. Ours did, at first.
- **Consolidated metadata matters far more over a network than locally.** 17
  requests before the first byte of data is a real cost in a browser. Might be
  worth `vcf2zarr` writing it by default, or a note in the docs for anyone
  serving stores over HTTP.
- **Per-column, per-block requests add up.** Eighty for one screenful is fine on
  HTTP/2 and unpleasant otherwise. Zarr v3 sharding would fold many into one
  file and would help web readers a lot.
- **Putting every sample in one block is exactly right for browsing.** It lets a
  reader take a slab of genotypes as one contiguous copy. Worth knowing it is
  load-bearing for performance, not just tidy.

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

Sample names, chromosome names and filter names all come out of the store, so
the only thing you tell it is where the store is. See
[configuring plugins](https://jbrowse.org/jb2/docs/config_guides/plugins) if
that snippet needs context. Still in beta — not on npm or in the plugin store
yet, but the bundle above is hosted and works today.

**`infoFields`** picks which INFO fields to read, named without the `variant_`
prefix the store gives them. Empty by default: every INFO field is a separate
array and so costs another request, so the layout that makes genotypes cheap
makes "read everything" expensive. List only what a track needs (`SVTYPE` to
color by structural-variant type, `ANN` or `CSQ` for consequence severity).
Naming a field the store doesn't have is harmless.

## Making a store

```bash
pip install 'bio2zarr[vcf]'
vcf2zarr convert --zarr-format 3 input.vcf.gz output.vcz
python -c "import zarr; zarr.consolidate_metadata('output.vcz')"
```

That third line is optional but recommended for anything served over the web.
Without it, opening the store costs one small request per array — 17 before any
data arrives. Consolidating folds them into a single file at the top. The plugin
uses it when present and works fine when not.

## What it needs from a store

- **A `region_index`**, the small table saying which block of variants covers
  which stretch of the genome. It's what makes "show me
  chr22:20,100,000-20,140,000" answerable by arithmetic instead of by searching.
  `vcf2zarr` writes one by default; a store without one is refused with a
  message explaining why.
- **An `http://` or `https://` address.** A Zarr store is a folder of many files
  rather than one file, so there's nothing to hand to a file picker.
- Everything else is optional. Missing IDs, quality scores or filters just leave
  those fields blank, and a sites-only store with no genotypes still displays.

Two limitations, both inherited from the format rather than chosen here:

- An INFO integer that is genuinely -1 or -2 can't be represented — the spec
  reserves those to mean "missing" and "not applicable".
- `call_genotype` declares its default value as 0, and 0 means the reference
  allele, so a missing block of genotypes would read as everyone matching the
  reference rather than as "no data". In practice `vcf2zarr` writes every block.

## Details, for the curious

<details>
<summary>Where the time actually goes</summary>

Median of 5, reading from local disk so transfer is free for both:

|             | reading the data | building genotypes | total  |
| ----------- | ---------------- | ------------------ | ------ |
| indexed VCF | 34 ms            | 563 ms             | 598 ms |
| VCF Zarr    | 61 ms            | 688 ms             | 749 ms |

The second column dominates both, and it's the same work either way: the
display asks for a genotype label per sample per variant, which is 3.4 million
of them here. `@gmod/vcf` is very good at it and defers all of it until asked,
which is why its first column is so small.

End to end in a browser the difference disappears entirely — run-to-run spread
was ±30%, several times any gap between the two, and ratios across HTTP/2 and
HTTP/1.1 at 0, 25 and 75 ms round-trip ranged from 0.65x to 1.66x with no
pattern.

</details>

<details>
<summary>How a region query works</summary>

Two passes. First it reads only the three narrow columns saying where each
variant is (position, chromosome, length) for the blocks `region_index` flagged,
and works out exactly which rows overlap the region asked for. Then it reads
every other column — genotypes included — for just those rows.

The extra round trip pays for itself many times over, because pulling rows out
of a decompressed block costs in proportion to how many rows you ask for.
Narrowing from "whole blocks" to "the rows that actually overlap" took one query
from 2.6 seconds to 0.75.

</details>

<details>
<summary>A slow copy in the Zarr library, and the way around it</summary>

Most of that 2.6 seconds turned out not to be decompression. The JavaScript Zarr
library copies a slice out of a decompressed block one dimension at a time and
only combines the innermost one into a bulk copy, so pulling 1375 variants ×
2504 samples of genotypes performed 3.4 million tiny two-byte copies.

A read taking _every_ sample and _both_ haplotypes is one unbroken run of
memory, so it can be a single copy per block instead. That's
[`readRows.ts`](src/VcfZarrAdapter/readRows.ts), and it took that part from
1493 ms to 61 ms. It falls back to the library's normal path for any store whose
blocks aren't shaped that way.

The library can do the same for everyone, and there's now a patch open upstream:
[zarrita.js#443](https://github.com/manzt/zarrita.js/pull/443). Reading a 40 kb
window of the 1000 Genomes chr22 store through it — 5345 rows × 2504 samples ×
2, so 27 million numbers — went from **7126 ms to 116 ms**, about 61x, with
blosc decompression now most of what's left. On an uncompressed array, where the
copy is all there is, 1592 ms to 5 ms.

`readRows.ts` stays until a zarrita release includes that.
[docs/zarrita-copy-issue.md](docs/zarrita-copy-issue.md) has the standalone
reproducer and what else came out of it.

</details>

<details>
<summary>Why this is a separate plugin from jbrowse-plugin-zarr</summary>

`vcf2zarr` compresses with blosc, so the blosc decompressor has to ship in the
browser bundle — about 600 KB, 230 KB compressed, downloaded when the page
loads. Keeping this separate from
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
pnpm betabuild     # check, build, upload to the demo bucket, verify via CDN
```

`test/data/1kg_chr22_tiny.vcz` is 40 variants × 8 samples of real 1000 Genomes
data, converted by `vcf2zarr` rather than hand-written, so the tests exercise
real compression. Expected genotypes come from `bcftools` over the same records
(`test/data/1kg_chr22_tiny.vcf.gz`). A second copy chunked differently
(`..._split.vcz`) covers the code path large cohorts take.

<details>
<summary>Reproducing the measurements</summary>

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

</details>

<details>
<summary>Publishing</summary>

`pnpm betabuild` publishes to `s3://jbrowse.org/demos/vcf-zarr/`, which is what
the URL in the config above serves. It re-downloads the result through the CDN
afterwards and fails if it doesn't match what was just built — an upload the CDN
edge keeps shadowing otherwise looks exactly like a successful one.

</details>
