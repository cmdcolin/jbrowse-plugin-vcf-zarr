import {
  chunkRowRuns,
  contigsWithData,
  makeRegionIndex,
  selectChunks,
  toRuns,
} from './regionIndex'

// [chunk, contig, startPos, endPos, maxEndPos, numRecords], the column order
// the spec fixes. Rows here mirror the shape vcf2zarr writes for 1000 Genomes
// chr22: contig 21, 1000 records per chunk, and a leading chunk whose maxEnd
// runs well past its last POS because a 151 kb <CN2> starts inside it.
const INDEX = makeRegionIndex(
  Int32Array.from([
    0, 21, 19973106, 20029201, 20124645, 1000,
    1, 21, 20029204, 20062412, 20062412, 1000,
    2, 21, 20062447, 20097245, 20097245, 1000,
    3, 22, 100, 5000, 5000, 400,
  ]),
)

test('rejects an index whose row width is not the spec column count', () => {
  expect(() => makeRegionIndex(Int32Array.from([1, 2, 3]))).toThrow(
    /must have 6 columns/,
  )
})

test('matches only chunks on the queried contig', () => {
  expect(selectChunks(INDEX, 22, 0, 10_000)).toEqual({
    chunks: [3],
    numRecords: 400,
  })
  expect(selectChunks(INDEX, 5, 0, 100_000_000)).toBeUndefined()
})

test('spans every chunk a wide query touches', () => {
  expect(selectChunks(INDEX, 21, 20_000_000, 20_070_000)).toEqual({
    chunks: [0, 1, 2],
    numRecords: 3000,
  })
})

// The expensive mistake this guards: collapsing the matched set to
// firstChunk..lastChunk. Chunk 0's maxEnd runs 95 kb past its own last record,
// so a query out at 20,100,000 matches chunk 0 and chunk 4 — and a collapsed
// span would also pull chunks 1, 2 and 3, none of which hold an overlapping
// record. On the real store that was 25 MB of genotypes decoded instead of 15.
test('does not fill in chunks between two matches that hold nothing', () => {
  const wide = makeRegionIndex(
    Int32Array.from([
      0, 21, 19_973_106, 20_029_201, 20_124_645, 1000, 1, 21, 20_029_204,
      20_062_412, 20_062_412, 1000, 2, 21, 20_062_447, 20_097_245, 20_097_245,
      1000, 3, 21, 20_097_313, 20_126_322, 20_126_322, 1000,
    ]),
  )
  expect(selectChunks(wide, 21, 20_100_000, 20_110_000)?.chunks).toEqual([0, 3])
})

test('finds a chunk from the far end of a record that outruns it', () => {
  // 20,100,000 is past chunk 0's last POS (20,029,201) but inside the <CN2>
  // that starts in it, and before chunk 1 begins. Matching on the last POS
  // instead of maxEnd would drop the only record covering that locus.
  expect(selectChunks(INDEX, 21, 20_100_000, 20_100_100)).toEqual({
    chunks: [0],
    numRecords: 1000,
  })
})

test('treats index positions as 1-based and inclusive at both edges', () => {
  // chunk 3 covers POS 100..5000, i.e. 0-based [99, 5000)
  expect(selectChunks(INDEX, 22, 99, 100)?.chunks).toEqual([3])
  // a region ending exactly at that first base does not overlap it
  expect(selectChunks(INDEX, 22, 98, 99)).toBeUndefined()
  // nor does one starting exactly at the inclusive max end
  expect(selectChunks(INDEX, 22, 5000, 5100)).toBeUndefined()
  expect(selectChunks(INDEX, 22, 4999, 5100)?.chunks).toEqual([3])
})

test('reports the contigs that actually carry records', () => {
  expect([...contigsWithData(INDEX)].sort((a, b) => a - b)).toEqual([21, 22])
})

test('collapses consecutive values into half-open runs', () => {
  expect(toRuns([0, 1, 2, 7, 8])).toEqual([
    { start: 0, end: 3 },
    { start: 7, end: 9 },
  ])
  expect(toRuns([])).toEqual([])
  // a gap within the merge distance stays one run: another run is another
  // request per column, which costs more than the rows it saves
  expect(toRuns([0, 5], 8)).toEqual([{ start: 0, end: 6 }])
  expect(toRuns([0, 5], 2)).toEqual([
    { start: 0, end: 1 },
    { start: 5, end: 6 },
  ])
})

test('turns matched chunks into row ranges, clamped to the array', () => {
  expect(chunkRowRuns([0, 3, 4], 1000, 4500)).toEqual([
    { start: 0, end: 1000 },
    { start: 3000, end: 4500 },
  ])
})
