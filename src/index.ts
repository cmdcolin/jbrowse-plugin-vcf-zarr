import Plugin from '@jbrowse/core/Plugin'

import VcfZarrAdapterF from './VcfZarrAdapter'
import { version } from '../package.json'

import type PluginManager from '@jbrowse/core/PluginManager'

export default class VcfZarrPlugin extends Plugin {
  name = 'VcfZarrPlugin'
  version = version

  install(pluginManager: PluginManager) {
    VcfZarrAdapterF(pluginManager)
  }
}
