import AdapterType from '@jbrowse/core/pluggableElementTypes/AdapterType'

import configSchema from './configSchema'

import type PluginManager from '@jbrowse/core/PluginManager'

export default function VcfZarrAdapterF(pluginManager: PluginManager) {
  pluginManager.addAdapterType(
    () =>
      new AdapterType({
        name: 'VcfZarrAdapter',
        displayName: 'VCF Zarr adapter',
        configSchema,
        getAdapterClass: () => import('./VcfZarrAdapter').then(r => r.default),
      }),
  )
}
