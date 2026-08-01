import { isUriLocation } from '@jbrowse/core/util'
import { getFetcher, resolveUriLocation } from '@jbrowse/core/util/io'

import type PluginManager from '@jbrowse/core/PluginManager'
import type { FileLocation } from '@jbrowse/core/util/types'
import type { FetchStore } from 'zarrita'

// Opening the root of a Zarr v3 store through JBrowse's fetcher, so an
// authenticated internet account still applies. `open.v3` explicitly rather
// than the auto-detecting `open`: that probes for v2 metadata first, which is
// two 404 round trips before anything is read.
export async function openZarrGroup({
  adapterName,
  location,
  pluginManager,
  // Look for consolidated metadata at the root. Worth one extra read of
  // zarr.json only for a store with many arrays to open — see below.
  consolidated = false,
}: {
  adapterName: string
  location: FileLocation
  pluginManager: PluginManager | undefined
  consolidated?: boolean
}) {
  const zarr = await import('zarrita')
  if (!isUriLocation(location)) {
    throw new Error(
      `${adapterName} needs a URI: a Zarr store is a directory of chunk files, which only an HTTP(S) location can serve`,
    )
  }
  const resolved = resolveUriLocation(location)
  const fetcher = getFetcher(resolved, pluginManager)
  const store: FetchStore = new zarr.FetchStore(
    resolved.uri.replace(/\/+$/, ''),
    { fetch: request => fetcher(request) },
  )
  // A store written with consolidated metadata answers every array's zarr.json
  // out of the root document: on a VCF Zarr that is 17 metadata requests
  // collapsed into 1, and probing for the spec's optional arrays becomes free
  // rather than a 404 apiece. `maybe`, because nothing requires a store to have
  // it — a store without it costs one extra read of zarr.json and then behaves
  // as the plain store. Pinned to 'v3' so the miss is that one read and not
  // also a `.zmetadata` 404 from the v2 spelling.
  return zarr.open.v3(
    consolidated
      ? await zarr.withMaybeConsolidatedMetadata(store, { format: 'v3' })
      : store,
    { kind: 'group' },
  )
}
