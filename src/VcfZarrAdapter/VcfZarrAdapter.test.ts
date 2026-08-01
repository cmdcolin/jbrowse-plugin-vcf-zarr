import { readFile } from 'fs/promises'
import path from 'path'

import { firstValueFrom, toArray } from 'rxjs'

import VcfZarrAdapter from './VcfZarrAdapter'
import configSchema from './configSchema'

import type { Feature, Region } from '@jbrowse/core/util'

// A real vcf2zarr store, not a hand-written one: 40 records x 8 samples of
// 1000 Genomes phase 3 chr22, written with `--zarr-format 3 -l 15` so the 40
// variants land in three chunks and a query has to pick among them. Reading
// it exercises the codecs a VCF Zarr actually uses — blosc/zstd with a
// bitshuffle filter over int8 genotypes, vlen-utf8 for alleles — which is the
// half of the format a stub would quietly skip.
const STORE_DIR = path.join(__dirname, '..', '..', 'test', 'data')
const STORE_NAME = '1kg_chr22_tiny.vcz'

const SAMPLES = [
  'HG00096',
  'HG00097',
  'HG00099',
  'HG00100',
  'HG00101',
  'HG00102',
  'HG00103',
  'HG00105',
]

function makeAdapter(config: Record<string, unknown> = {}) {
  return new VcfZarrAdapter(
    configSchema.create({ uri: `http://localhost/${STORE_NAME}`, ...config }),
  )
}

// @jbrowse/core 4.3.0, the oldest host this plugin still builds against, has
// no getFeaturesArray on the base adapter yet.
function collect(adapter: VcfZarrAdapter, r: Region) {
  return firstValueFrom(adapter.getFeatures(r).pipe(toArray()))
}

function region(start: number, end: number) {
  return { refName: '22', start, end, assemblyName: 'hg19' }
}

let fetchCalls: string[] = []

beforeEach(() => {
  fetchCalls = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    const { pathname } = new URL(url)
    fetchCalls.push(pathname)
    return readFile(path.join(STORE_DIR, pathname)).then(
      body => new Response(new Uint8Array(body), { status: 200 }),
      () => new Response(null, { status: 404 }),
    )
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

test('reads contigs and samples from the store arrays', async () => {
  const adapter = makeAdapter()
  // contig_id names all 86 contigs of the VCF header; only the one with rows
  // in region_index should claim to have data
  expect(await adapter.getRefNames()).toEqual(['22'])
  expect((await adapter.getSources([])).map(s => s.name)).toEqual(SAMPLES)
})

test('returns the variants overlapping a region, with VCF coordinates', async () => {
  const adapter = makeAdapter()
  const features = await collect(adapter, region(20000705, 20000800))
  // bcftools view -r 22:20000706-20000800 on the same records
  expect(features.map(f => f.get('start'))).toEqual([
    20000705, 20000741, 20000768, 20000770, 20000792,
  ])
  expect(features.map(f => f.get('REF'))).toEqual([
    'G',
    'TAGTG',
    'G',
    'A',
    'T',
  ])
  expect(features.map(f => f.get('ALT'))).toEqual([
    ['A'],
    ['T'],
    ['T'],
    ['C'],
    ['C'],
  ])
  // POS is 1-based and variant_length is the BCF rlen, so a 5bp REF deletion
  // spans five bases from a 0-based start
  expect(features[1]!.get('end')).toBe(20000746)
  expect(features.map(f => f.get('type'))).toEqual([
    'SNV',
    'deletion',
    'SNV',
    'SNV',
    'SNV',
  ])
})

test('decodes genotypes back into their VCF spelling', async () => {
  const adapter = makeAdapter()
  // bcftools view -r 22:20000428: G T  1|0 0|0 1|0 0|0 0|0 0|1 0|0 0|0
  const [feature] = await collect(adapter, region(20000427, 20000428))
  const genotypes = feature!.get('genotypes')
  expect(Object.keys(genotypes)).toEqual(SAMPLES)
  expect(SAMPLES.map(name => genotypes[name])).toEqual([
    '1|0',
    '0|0',
    '1|0',
    '0|0',
    '0|0',
    '0|1',
    '0|0',
    '0|0',
  ])
})

test('offers the allocation-free processGenotypes path', async () => {
  const adapter = makeAdapter()
  const [feature] = await collect(adapter, region(20000427, 20000428))
  const seen: [number, string][] = []
  // duck-typed exactly as plugin-variants' hasProcessGenotypes detects it
  const withProcess = feature as Feature & {
    processGenotypes: (
      cb: (str: string, start: number, end: number, idx: number) => unknown,
    ) => void
  }
  expect(typeof withProcess.processGenotypes).toBe('function')
  withProcess.processGenotypes((str, start, end, idx) => {
    seen.push([idx, str.slice(start, end)])
  })
  expect(seen.slice(0, 4)).toEqual([
    [0, '1|0'],
    [1, '0|0'],
    [2, '1|0'],
    [3, '0|0'],
  ])
  // one interned string per distinct genotype, handed to every sample that
  // has it — that is what lets the callback contract be honored without
  // allocating a substring per sample
  expect(seen[1]![1]).toBe(seen[3]![1])
})

test('reads a screenful in two rounds: narrow columns, then the rest', async () => {
  const adapter = makeAdapter()
  await adapter.setup()
  fetchCalls = []
  await collect(adapter, region(20000699, 20000960))
  const chunks = fetchCalls
    .filter(p => p.includes('/c/'))
    .map(p => p.split('/')[2])
  // Phase one reads only the three positional columns, to find which rows
  // actually overlap. Phase two then reads every column for just those rows —
  // including call_genotype, where every sample's calls for the run arrive in
  // that one request, so the sample count never enters this number.
  expect(chunks.slice(0, 3)).toEqual([
    'variant_position',
    'variant_contig',
    'variant_length',
  ])
  // sorted: phase two issues them together, and call_genotype goes through
  // readContiguousRows rather than the shared column read, so the order it
  // lands in is not part of the contract
  expect(chunks.slice(3).sort()).toEqual([
    'call_genotype',
    'call_genotype_phased',
    'variant_allele',
    'variant_contig',
    'variant_filter',
    'variant_id',
    'variant_length',
    'variant_position',
    'variant_quality',
  ])
})

test('falls back to per-array metadata when the store is not consolidated', async () => {
  const adapter = makeAdapter()
  await adapter.setup()
  const metadata = fetchCalls.filter(p => p.endsWith('zarr.json'))
  // vcf2zarr does not consolidate by default, so opening costs one zarr.json
  // per array plus the probe that looked for a consolidated root. Running
  // `zarr.consolidate_metadata()` over the store collapses all of these into
  // the single root read — see the adapter's `consolidated: true`.
  expect(metadata[0]).toBe(`/${STORE_NAME}/zarr.json`)
  expect(metadata.length).toBeGreaterThan(10)
})

test('narrows to the requested span inside a chunk', async () => {
  const adapter = makeAdapter()
  const wide = await collect(adapter, region(20000699, 20000960))
  const narrow = await collect(adapter, region(20000699, 20000750))
  // both queries hit the same chunk; only the narrow one's rows are returned.
  // POS 20000699 (0-based [20000698, 20000699)) ends exactly at the region
  // start, so it does not overlap and is excluded
  expect(wide.length).toBeGreaterThan(narrow.length)
  expect(narrow.map(f => f.get('start'))).toEqual([20000705, 20000741])
})

test('gives every record a stable id across differently-aligned queries', async () => {
  const adapter = makeAdapter()
  const [fromFirst] = await collect(adapter, region(20000949, 20000951))
  const all = await collect(adapter, region(0, 30_000_000))
  const matching = all.find(f => f.get('start') === 20000949)
  expect(fromFirst!.id()).toBe(matching!.id())
})

test('returns nothing for a refName the store does not carry', async () => {
  const adapter = makeAdapter()
  const features = await collect(adapter, {
    refName: 'chrUnknown',
    start: 0,
    end: 1000,
    assemblyName: 'hg19',
  })
  expect(features).toEqual([])
})

test('estimates region bytes from the index alone', async () => {
  const adapter = makeAdapter()
  await adapter.getRefNames()
  const before = fetchCalls.length
  // 15 records x 8 samples x 2 ploidy, over the pessimistic compression floor
  expect(await adapter.getRegionByteSize([region(20000699, 20000800)])).toBe(12)
  expect(await adapter.getRegionByteSize([region(0, 30_000_000)])).toBe(32)
  expect(fetchCalls).toHaveLength(before)
})

test('reads INFO fields only when the config names them', async () => {
  const bare = makeAdapter()
  const [feature] = await collect(bare, region(20000949, 20000951))
  expect(feature!.get('INFO')).toEqual({})

  // the fixture was written with INFO stripped, so a named field is absent
  // from the store: it should be skipped, not fail the query
  const withInfo = makeAdapter({ infoFields: ['AF', 'SVTYPE'] })
  const [same] = await collect(withInfo, region(20000949, 20000951))
  expect(same!.get('INFO')).toEqual({})
})

test('exposes QUAL and FILTER from their own arrays', async () => {
  const adapter = makeAdapter()
  const [feature] = await collect(adapter, region(20000949, 20000951))
  expect(feature!.get('QUAL')).toBe(100)
  expect(feature!.get('FILTER')).toBe('PASS')
  expect(feature!.get('name')).toBeUndefined()
})
