import { BoolArray } from 'zarrita'

import type { InfoColumn } from './VcfZarrFeature'
import type { IntegerArray } from './genotypes'
import type { Chunk, DataType } from 'zarrita'

// zarrita hands back a union over every dtype it can decode, because a store
// opened without a compile-time dtype could be any of them. These narrow that
// union at the one place a column enters the adapter, so the rest of the code
// works with real types instead of casts, and a store whose dtype contradicts
// the spec fails naming the array rather than producing wrong numbers.
type AnyChunk = Chunk<DataType>

function isIntegerArray(data: AnyChunk['data']): data is IntegerArray {
  return (
    data instanceof Int8Array ||
    data instanceof Int16Array ||
    data instanceof Int32Array
  )
}

function isFloatArray(
  data: AnyChunk['data'],
): data is Float32Array | Float64Array {
  return data instanceof Float32Array || data instanceof Float64Array
}

function isStringArray(data: AnyChunk['data']): data is string[] {
  return Array.isArray(data)
}

// zarrita decodes `bool` into its own BoolArray, a one-byte-per-value view
// that is neither a TypedArray nor an array.
function isBoolArray(data: AnyChunk['data']): data is BoolArray {
  return data instanceof BoolArray
}

function wrongType(
  path: string,
  expected: string,
  data: AnyChunk['data'],
): never {
  throw new Error(
    `VCF Zarr array "${path}" must be ${expected}, got ${data.constructor.name}`,
  )
}

export function asIntegers(path: string, chunk: AnyChunk) {
  return isIntegerArray(chunk.data)
    ? chunk.data
    : wrongType(path, 'an integer array', chunk.data)
}

export function asFloats(path: string, chunk: AnyChunk) {
  return isFloatArray(chunk.data)
    ? chunk.data
    : wrongType(path, 'a float array', chunk.data)
}

export function asStrings(path: string, chunk: AnyChunk) {
  return isStringArray(chunk.data)
    ? chunk.data
    : wrongType(path, 'a string array', chunk.data)
}

export function asBooleans(path: string, chunk: AnyChunk) {
  return isBoolArray(chunk.data)
    ? chunk.data
    : wrongType(path, 'a boolean array', chunk.data)
}

// An INFO column, whichever of the four dtype families it turns out to be.
export function asInfoColumn(
  path: string,
  chunk: AnyChunk,
  width: number,
): InfoColumn {
  const { data } = chunk
  if (isBoolArray(data)) {
    return { kind: 'flag', values: data }
  }
  if (isStringArray(data)) {
    return { kind: 'string', width, values: data }
  }
  if (isIntegerArray(data) || isFloatArray(data)) {
    return { kind: 'number', width, values: data }
  }
  return wrongType(path, 'a string, numeric or boolean array', data)
}
