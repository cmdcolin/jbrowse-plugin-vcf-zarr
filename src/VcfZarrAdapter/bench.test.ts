import { readFile, writeFile } from 'fs/promises'
import path from 'path'

import { TabixIndexedFile } from '@gmod/tabix'
import VcfParser from '@gmod/vcf'
import { LocalFile } from 'generic-filehandle2'
import { firstValueFrom, toArray } from 'rxjs'

import VcfZarrAdapter from './VcfZarrAdapter'
import configSchema from './configSchema'

import type { Feature } from '@jbrowse/core/util'

// Needs a full-size pair to say anything: a .vcz store and the tabix VCF of
// the same records. The committed fixture is 40 variants, far too small for
// the costs here to separate from noise, so this skips unless VCZ_BENCH_DIR
// points at a directory holding kg_chr22.vcz and chr22_sub.vcf.gz(.tbi).
// Build them with the recipe in the README's benchmark section.
const BENCH_DIR = process.env.VCZ_BENCH_DIR
const describeBench = BENCH_DIR ? describe : describe.skip
const SCRATCH = BENCH_DIR ?? ''

const REGION = {
  refName: '22',
  start: 20_100_000,
  end: 20_140_000,
  assemblyName: 'hg19',
}
const REPEATS = 5

// Only the Zarr half runs behind a stubbed fetch — @gmod/tabix loads a wasm
// inflate through the real one, and a stub that swallows that request hands
// WebAssembly.instantiate an empty buffer.
const realFetch = globalThis.fetch
function stubFetch() {
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    if (!url.startsWith('http://localhost/')) {
      return realFetch(input)
    }
    const { pathname } = new URL(url)
    return readFile(path.join(SCRATCH, pathname)).then(
      body => new Response(new Uint8Array(body), { status: 200 }),
      () => new Response(null, { status: 404 }),
    )
  }
}
function unstubFetch() {
  globalThis.fetch = realFetch
}

// Everything the multi-sample display's worker asks of a feature before it can
// paint: the genotype map per variant (computeSampleInfo) and the ALT list.
function consume(features: Feature[]) {
  let cells = 0
  for (const f of features) {
    // the display reads ALT per feature too; keep it in the measured work
    expectDefined(f.get('ALT'))
    const genotypes = f.get('genotypes') as Record<string, string>
    for (const name in genotypes) {
      cells += genotypes[name] === undefined ? 0 : 1
    }
  }
  return cells
}

// a use of the value that the optimiser cannot drop, without an assertion
// running 1375 times inside a timed loop
function expectDefined(value: unknown) {
  if (value === undefined) {
    throw new Error('missing')
  }
}

async function zarrRun() {
  stubFetch()
  const adapter = new VcfZarrAdapter(
    configSchema.create({
      uri: 'http://localhost/kg_chr22.vcz',
      infoFields: ['AF', 'AC', 'SVTYPE'],
    }),
  )
  await adapter.setup()
  const t = performance.now()
  const features = await firstValueFrom(
    adapter.getFeatures(REGION).pipe(toArray()),
  )
  const fetched = performance.now() - t
  const t2 = performance.now()
  const cells = consume(features)
  unstubFetch()
  return {
    fetch: fetched,
    consume: performance.now() - t2,
    n: features.length,
    cells,
  }
}

async function tabixRun() {
  const vcf = new TabixIndexedFile({
    filehandle: new LocalFile(path.join(SCRATCH, 'chr22_sub.vcf.gz')),
    tbiFilehandle: new LocalFile(path.join(SCRATCH, 'chr22_sub.vcf.gz.tbi')),
  })
  const parser = new VcfParser({ header: await vcf.getHeader() })
  const t = performance.now()
  const lines: string[] = []
  await vcf.getLines(REGION.refName, REGION.start, REGION.end, {
    lineCallback: line => lines.push(line),
  })
  const variants = lines.map(l => parser.parseLine(l))
  const fetched = performance.now() - t
  const t2 = performance.now()
  let cells = 0
  for (const v of variants) {
    expectDefined(v.ALT)
    const genotypes = v.GENOTYPES()
    for (const name in genotypes) {
      cells += genotypes[name] === undefined ? 0 : 1
    }
  }
  return {
    fetch: fetched,
    consume: performance.now() - t2,
    n: variants.length,
    cells,
  }
}

const median = (xs: number[]) =>
  [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!

describeBench('benchmark', () => {
  test('adapter layer, zarr vs tabix', async () => {
    const log: string[] = []
    for (const [name, run] of [
      ['VcfZarrAdapter', zarrRun],
      ['tabix + @gmod/vcf', tabixRun],
    ] as const) {
      const fetches: number[] = []
      const consumes: number[] = []
      let last!: Awaited<ReturnType<typeof run>>
      for (let i = 0; i < REPEATS; i++) {
        last = await run()
        fetches.push(last.fetch)
        consumes.push(last.consume)
      }
      log.push(
        `${name.padEnd(20)} fetch+decode ${median(fetches).toFixed(0).padStart(5)} ms   ` +
          `genotype access ${median(consumes).toFixed(0).padStart(5)} ms   ` +
          `total ${(median(fetches) + median(consumes)).toFixed(0).padStart(5)} ms   ` +
          `(${last.n} variants, ${last.cells} cells)`,
      )
    }
    await writeFile('/tmp/bench.txt', log.join('\n'))
    // eslint-disable-next-line no-console
    console.log(`\n${log.join('\n')}\n`)
    expect(log).toHaveLength(2)
  }, 600_000)
})
