// SO term and human-readable description for a variant record, from REF/ALT
// alone. The variants plugin derives the same two strings from a @gmod/vcf
// parse; there is no @gmod/vcf here (a VCF Zarr store was never text), and
// @jbrowse/plugin-variants is not in the host's re-export map, so the rules are
// restated. Displays key layout and the SV/breakend widget panels off `type`,
// so it has to name the same terms.

const altTypeToSO: Record<string, string> = {
  '<DEL>': 'deletion',
  '<INS>': 'insertion',
  '<DUP>': 'duplication',
  '<INV>': 'inversion',
  '<INVDUP>': 'inverted_duplication',
  '<CNV>': 'copy_number_variation',
  '<TRA>': 'translocation',
  '<DUP:TANDEM>': 'tandem_duplication',
  '<NON_REF>': 'sequence_variant',
  '<*>': 'sequence_variant',
}

// Bracket forms (`G[chr2:100[`), single breakends (`.A` / `G.`), and the
// symbolic-mate form (`G<DEL>`, angle bracket past position 0 — a leading `<`
// is a plain symbolic allele instead).
function isBreakend(alt: string) {
  return (
    alt.includes('[') ||
    alt.includes(']') ||
    alt.startsWith('.') ||
    alt.endsWith('.') ||
    alt.lastIndexOf('<') > 0
  )
}

function isSymbolic(alt: string) {
  return alt.startsWith('<') || isBreakend(alt)
}

// Walk the term and its parents, most specific first: '<INS:ME:ALU>' ->
// '<INS:ME>' -> '<INS>'. Only when no level names a known class do we consult
// the header's `##ALT=<ID=...>` ids, which are keyed without angle brackets.
function findSymbolicSOTerm(alt: string, altMetaIds: Set<string>) {
  const id = alt.slice(1, -1)
  const parts = id.split(':')
  for (let i = parts.length; i > 0; i--) {
    const term = `<${parts.slice(0, i).join(':')}>`
    if (term in altTypeToSO) {
      return altTypeToSO[term]!
    }
    // integer copy-number alleles <CN0>, <CN1>, ... emitted by 1000 Genomes,
    // gnomAD-SV and dbVar for multiallelic CNVs
    if (/^<CN\d+>$/.test(term)) {
      return 'copy_number_variation'
    }
  }
  return altMetaIds.has(id) ? 'sequence_variant' : 'variant'
}

function getSOTerm(alt: string, ref: string, altMetaIds: Set<string>) {
  if (alt.startsWith('<')) {
    return findSymbolicSOTerm(alt, altMetaIds)
  }
  // `*` marks an allele an overlapping deletion consumed. It is one character
  // like an SNV alt, so the length comparison below would call it one.
  if (alt === '*') {
    return 'sequence_variant'
  }
  if (isBreakend(alt)) {
    return 'breakend'
  }
  if (ref.length === 1 && alt.length === 1) {
    return 'SNV'
  }
  if (ref.length === alt.length) {
    return 'substitution'
  }
  return ref.length < alt.length ? 'insertion' : 'deletion'
}

const ABBREVIATE_ALLELE_THRESHOLD = 10

function abbreviateAllele(seq: string) {
  return seq.length >= ABBREVIATE_ALLELE_THRESHOLD ? `${seq.length}bp` : seq
}

export function getSOTermAndDescription(
  ref: string,
  alt: string[],
  altMetaIds: Set<string>,
): [string, string] {
  if (alt.length === 0) {
    return ['remark', 'no alternative alleles']
  }
  const terms = [...new Set(alt.map(a => getSOTerm(a, ref, altMetaIds)))]
  const description = alt.every(isSymbolic)
    ? alt.join(',')
    : `${abbreviateAllele(ref)} -> ${alt.map(abbreviateAllele).join(',')}`
  return [terms.join(','), description]
}

// `##ALT=<ID=CN0,Description="...">` ids out of the store's
// `vcf_meta_information` attribute, which carries the VCF header lines as
// [key, value] pairs. Only the ids matter — they are the last-resort lookup in
// findSymbolicSOTerm.
export function parseAltMetaIds(metaInformation: unknown) {
  const ids = new Set<string>()
  if (Array.isArray(metaInformation)) {
    for (const entry of metaInformation) {
      if (Array.isArray(entry) && entry[0] === 'ALT') {
        const match = /ID=([^,>]+)/.exec(String(entry[1]))
        if (match) {
          ids.add(match[1]!)
        }
      }
    }
  }
  return ids
}
