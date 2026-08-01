import { GenotypeStringCache } from './genotypes'

function decode(calls: number[], ploidy: number, phased: boolean) {
  const cache = new GenotypeStringCache()
  const array = Int8Array.from(calls)
  const results: (string | undefined)[] = []
  for (let offset = 0; offset < calls.length; offset += ploidy) {
    results.push(cache.get(array, offset, ploidy, phased))
  }
  return results
}

test('renders diploid calls in their VCF spelling', () => {
  expect(decode([0, 0, 0, 1, 1, 1, 2, 0], 2, true)).toEqual([
    '0|0',
    '0|1',
    '1|1',
    '2|0',
  ])
  expect(decode([0, 0, 0, 1], 2, false)).toEqual(['0/0', '0/1'])
})

test('renders -1 as the no-call allele', () => {
  expect(decode([-1, -1, 0, -1], 2, false)).toEqual(['./.', '0/.'])
})

test('treats -2 fill as a shorter genotype, not an allele', () => {
  // a haploid call in a store whose max ploidy is 2
  expect(decode([1, -2], 2, false)).toEqual(['1'])
  // a record with no call at all for this sample yields nothing, so the
  // sample is absent from the genotype map rather than present as a no-call
  expect(decode([-2, -2], 2, false)).toEqual([undefined])
})

test('handles ploidy other than two', () => {
  expect(decode([0, 1, 1], 3, true)).toEqual(['0|1|1'])
  expect(decode([0, 1, -2], 3, false)).toEqual(['0/1'])
  expect(decode([0, 1], 1, true)).toEqual(['0', '1'])
})

test('hands back one interned string per distinct genotype', () => {
  const cache = new GenotypeStringCache()
  const calls = Int8Array.from([0, 1, 0, 1, 1, 0])
  const first = cache.get(calls, 0, 2, true)
  const second = cache.get(calls, 2, 2, true)
  const different = cache.get(calls, 4, 2, true)
  expect(first).toBe(second)
  expect(different).toBe('1|0')
  // phase is part of the identity: the same alleles unphased are a new string
  expect(cache.get(calls, 0, 2, false)).toBe('0/1')
})

test('renders multi-digit allele indices past the packed-key range', () => {
  const calls = Int16Array.from([300, 1, 0, 251])
  const cache = new GenotypeStringCache()
  expect(cache.get(calls, 0, 2, true)).toBe('300|1')
  expect(cache.get(calls, 2, 2, true)).toBe('0|251')
})
