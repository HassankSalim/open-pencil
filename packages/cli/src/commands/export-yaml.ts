import { defineCommand } from 'citty'
import { basename, extname, resolve, dirname, join } from 'node:path'

import { exportSceneGraphToYaml } from '@open-pencil/core'
import { writeAssets } from '@open-pencil/core/yaml-assets'
import { loadDocument } from '../headless'
import { ok, dim, bold, printError } from '../format'

export default defineCommand({
  meta: { description: 'Export a .fig file to YAML (open-pencil-yaml v1)' },
  args: {
    file: { type: 'positional', description: '.fig file path', required: true },
    output: {
      type: 'string',
      alias: 'o',
      description: 'Output YAML file path (default: <name>.yaml)'
    },
    page: {
      type: 'string',
      description: 'Export a single page by name (default: all pages in one file)'
    },
    'all-pages': {
      type: 'boolean',
      description: 'Write one YAML file per page: <name>-<page>.yaml'
    }
  },
  async run({ args }) {
    const graph = await loadDocument(args.file)
    const pages = graph.getPages()

    if (pages.length === 0) {
      printError('No pages found in the .fig file.')
      process.exit(1)
    }

    const base = basename(args.file, extname(args.file))

    // ── Single page by name ────────────────────────────────────────────────
    if (args.page) {
      const page = pages.find((p) => p.name === args.page)
      if (!page) {
        printError(
          `Page "${args.page}" not found. Available pages:\n` +
            pages.map((p) => `  • ${p.name}`).join('\n')
        )
        process.exit(1)
      }

      const yamlPath = resolve(args.output ?? `${base}.yaml`)
      const assetsDir = join(dirname(yamlPath), `${basename(yamlPath, '.yaml')}.assets`)
      const assetsDirName = basename(assetsDir)

      const { yaml, assets } = await exportSceneGraphToYaml(graph, {
        pageId: page.id,
        assetsDirName
      })

      await Bun.write(yamlPath, yaml)
      const written = await maybeWriteAssets(assets, assetsDir)
      printSummary(yamlPath, yaml.length, assets.size, written)
      return
    }

    // ── All pages → separate files ─────────────────────────────────────────
    if (args['all-pages']) {
      // All pages share the same assets dir (assets are document-global)
      const firstYaml = resolve(args.output ?? `${base}-${sanitizeName(pages[0].name)}.yaml`)
      const assetsDir = join(dirname(firstYaml), `${base}.assets`)
      const assetsDirName = basename(assetsDir)

      let assetsWritten = false
      for (const page of pages) {
        const slug = sanitizeName(page.name)
        const yamlPath = resolve(dirname(firstYaml), `${base}-${slug}.yaml`)

        const { yaml, assets } = await exportSceneGraphToYaml(graph, {
          pageId: page.id,
          assetsDirName
        })

        await Bun.write(yamlPath, yaml)

        // Write assets once (idempotent — same bytes produce same filenames)
        if (!assetsWritten && assets.size > 0) {
          await writeAssets(assets, assetsDir)
          assetsWritten = true
        }

        console.log(ok(`${yamlPath}`) + dim(`  (${fmtBytes(yaml.length)}, page "${page.name}")`))
      }

      if (assetsWritten) {
        console.log(dim(`  assets → ${assetsDir}/images/ (${graph.images.size} files)`))
      }
      return
    }

    // ── Default: all pages in one file ────────────────────────────────────
    const yamlPath = resolve(args.output ?? `${base}.yaml`)
    const assetsDir = join(dirname(yamlPath), `${basename(yamlPath, '.yaml')}.assets`)
    const assetsDirName = basename(assetsDir)

    const { yaml, assets } = await exportSceneGraphToYaml(graph, { assetsDirName })

    await Bun.write(yamlPath, yaml)
    const written = await maybeWriteAssets(assets, assetsDir)
    printSummary(yamlPath, yaml.length, assets.size, written)
  }
})

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function maybeWriteAssets(
  assets: Map<string, Uint8Array>,
  assetsDir: string
): Promise<number> {
  if (assets.size === 0) return 0
  await writeAssets(assets, assetsDir)
  return assets.size
}

function printSummary(yamlPath: string, byteLen: number, total: number, written: number): void {
  console.log(ok(yamlPath) + dim(`  (${fmtBytes(byteLen)}, ${total} image${total !== 1 ? 's' : ''})`))
  if (written > 0) {
    const assetsDir = join(dirname(yamlPath), `${basename(yamlPath, '.yaml')}.assets`)
    console.log(dim(`  assets → ${assetsDir}/images/`))
  }
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Lowercase, spaces/special-chars → hyphens, collapse multiple hyphens. */
function sanitizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || 'page'
}

// Re-export bold so the import doesn't complain about unused
void bold
