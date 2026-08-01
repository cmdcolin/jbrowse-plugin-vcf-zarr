// call_genotype holds allele indices, not text: 0 is REF, 1+ an ALT, -1 a
// no-call and -2 the fill a record shorter than the store's max ploidy leaves
// behind. JBrowse's variant displays speak the VCF spelling ("0|1"), so the
// codes are rendered back into strings here.
//
// A cohort has only a handful of distinct genotypes, so the strings are
// interned: 2504 samples x 1000 variants resolves to the same dozen objects
// rather than 2.5 million. That is what makes the `processGenotypes` fast path
// worth offering — its contract is a string plus start/end offsets, and an
// interned string with start 0 satisfies it without allocating.
export type IntegerArray = Int8Array | Int16Array | Int32Array

const MISSING = -1
const FILL = -2

// Widest allele index the packed diploid key holds. Beyond it the general path
// builds the string directly, which is correct but uncached.
const MAX_PACKED_ALLELE = 250

function alleleToString(allele: number) {
  return allele === MISSING ? '.' : String(allele)
}

export class GenotypeStringCache {
  private diploid = new Map<number, string>()

  // Genotype for one sample, or undefined when the record has no call for it
  // at all (leading fill). `offset` is the sample's first slot in a flat
  // (samples x ploidy) row of call_genotype.
  get(
    calls: IntegerArray,
    offset: number,
    ploidy: number,
    phased: boolean,
  ): string | undefined {
    const first = calls[offset]!
    if (first === FILL) {
      return undefined
    }
    const separator = phased ? '|' : '/'
    if (ploidy === 2) {
      const second = calls[offset + 1]!
      if (second === FILL) {
        return alleleToString(first)
      }
      if (first <= MAX_PACKED_ALLELE && second <= MAX_PACKED_ALLELE) {
        const key =
          (first + 2) * 512 + (second + 2) * 2 + (phased ? 1 : 0)
        let genotype = this.diploid.get(key)
        if (genotype === undefined) {
          genotype = `${alleleToString(first)}${separator}${alleleToString(second)}`
          this.diploid.set(key, genotype)
        }
        return genotype
      }
    }
    let genotype = alleleToString(first)
    for (let i = 1; i < ploidy; i++) {
      const allele = calls[offset + i]!
      if (allele === FILL) {
        break
      }
      genotype += separator + alleleToString(allele)
    }
    return genotype
  }
}
