import fs from 'node:fs'
import http from 'node:http'
import * as esbuild from 'esbuild'
import { globalExternals } from '@fal-works/esbuild-plugin-global-externals'
import JBrowseReExports from '@jbrowse/core/ReExports/list'
import prettyBytes from 'pretty-bytes'

const isWatch = process.argv.includes('--watch')
const PORT = process.env.PORT ? +process.env.PORT : 9000

function createGlobalMap(jbrowseGlobals) {
  const globalMap = {}
  for (const global of jbrowseGlobals) {
    globalMap[global] = {
      varName: `JBrowseExports["${global}"]`,
      type: 'cjs',
    }
  }
  globalMap['@jbrowse/mobx-state-tree'] = {
    varName: `JBrowseExports["mobx-state-tree"]`,
    type: 'cjs',
  }
  return globalMap
}

const rebuildLogPlugin = {
  name: 'rebuild-log',
  setup({ onStart, onEnd }) {
    let time
    onStart(() => {
      time = Date.now()
    })
    onEnd(({ metafile, errors, warnings }) => {
      console.log(
        `Built in ${Date.now() - time} ms with ${errors.length} error(s) and ${warnings.length} warning(s)}`,
      )
      if (metafile) {
        for (const [file, metadata] of Object.entries(metafile.outputs)) {
          console.log(`Wrote ${prettyBytes(metadata.bytes)} to ${file}`)
        }
      }
    })
  },
}

// zarrita's codec registry reaches numcodecs for blosc/lz4/zstd, and esbuild
// pulls all three wasm builds into the bundle even though they are behind
// dynamic imports it may never take. A JBrowse plugin is fetched on page load,
// so that cost is paid by every session; lz4 and standalone zstd are stubbed
// with a throw naming the codec, so a store compressed that way fails with an
// explanation instead of silently wrong bytes.
//
// blosc is NOT stubbed, and it is why this plugin is ~600 KB where the
// signal-matrix one next door is 52 KB. vcf2zarr writes blosc by default (zstd
// inside blosc, bitshuffle over the int8 genotypes), so stubbing it would leave
// VcfZarrAdapter unable to read any store produced the normal way. Keeping the
// two adapters in separate plugins is what confines that cost to configs that
// actually load a VCF Zarr track. gzip, zlib, bytes, transpose, vlen-utf8 and
// crc32c are implemented inside zarrita itself and are unaffected either way.
const stubNumcodecs = {
  name: 'stub-numcodecs',
  setup(build) {
    build.onResolve({ filter: /^numcodecs\/(lz4|zstd)$/ }, args => ({
      path: args.path,
      namespace: 'numcodecs-stub',
    }))
    build.onLoad({ filter: /.*/, namespace: 'numcodecs-stub' }, args => ({
      contents: `const name = ${JSON.stringify(args.path.split('/').pop())}
export default {
  fromConfig() {
    throw new Error(
      \`jbrowse-plugin-vcf-zarr is built without the standalone \${name} codec; write the store with blosc (the vcf2zarr default) or gzip\`,
    )
  },
}`,
      loader: 'js',
    }))
  },
}

const globals = JBrowseReExports
const config = {
  entryPoints: ['src/index.ts'],
  bundle: true,
  globalName: 'JBrowsePluginVcfZarr',
  metafile: true,
  plugins: [
    globalExternals(createGlobalMap(globals)),
    stubNumcodecs,
    rebuildLogPlugin,
  ],
  ...(isWatch
    ? { outfile: 'dist/out.js' }
    : {
        outfile: 'dist/jbrowse-plugin-vcf-zarr.umd.production.min.js',
        sourcemap: true,
        minify: true,
      }),
}

if (isWatch) {
  const ctx = await esbuild.context(config)
  const internalPort = PORT + 400
  const { hosts } = await ctx.serve({ servedir: '.', port: internalPort })

  http
    .createServer((req, res) => {
      const proxyReq = http.request(
        {
          hostname: hosts[0],
          port: internalPort,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        proxyRes => {
          res.writeHead(proxyRes.statusCode, {
            ...proxyRes.headers,
            'Access-Control-Allow-Origin': '*',
          })
          proxyRes.pipe(res, { end: true })
        },
      )
      req.pipe(proxyReq, { end: true })
    })
    .listen(PORT)

  console.log(`Serving at http://${hosts[0]}:${PORT}`)
  await ctx.watch()
  console.log('Watching files...')
} else {
  const result = await esbuild.build(config)
  fs.writeFileSync('meta.json', JSON.stringify(result.metafile))
}
