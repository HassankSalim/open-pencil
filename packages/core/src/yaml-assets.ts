/**
 * yaml-assets.ts — Asset hash/write utilities for the YAML export format.
 *
 * Images are stored as content-addressed files in <outputDir>/images/:
 *   <sha256hex[0:16]>.<ext>
 *
 * This module is Node/Bun-only (uses node:crypto and node:fs/promises).
 */

import { createHash } from 'node:crypto'
import { mkdir, writeFile, readdir, readFile } from 'node:fs/promises'
import { join, basename } from 'node:path'

/**
 * Return the first 16 hex characters of the SHA-256 of `bytes`.
 * Used as the content-addressed filename prefix for image assets.
 */
export function hashAsset(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16)
}

/**
 * Detect the image file extension from magic bytes.
 * Falls back to 'bin' for unknown formats.
 */
function detectExtension(bytes: Uint8Array): string {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'png'
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpg'
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'webp'
  }
  // GIF: GIF87a or GIF89a
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return 'gif'
  }
  return 'bin'
}

/**
 * Write image assets to `<outputDir>/images/`.
 *
 * Each file is named `<hash16>.<ext>` where hash16 is the first 16 hex chars
 * of the SHA-256 of the image bytes. Files are content-addressed, so
 * identical images produce identical filenames (idempotent re-export).
 *
 * @param assets   Map of SceneGraph image hash → raw bytes (from SceneGraph.images).
 * @param outputDir  Path to the design.assets directory (e.g. "./my-design.assets").
 * @returns Map of SceneGraph image hash → YAML-relative path
 *          (e.g. "./my-design.assets/images/abc123def456789a.png").
 */
export async function writeAssets(
  assets: Map<string, Uint8Array>,
  outputDir: string
): Promise<Map<string, string>> {
  const imagesDir = join(outputDir, 'images')
  await mkdir(imagesDir, { recursive: true })

  const result = new Map<string, string>()

  for (const [sceneHash, bytes] of assets) {
    const ext = detectExtension(bytes)
    const hash16 = hashAsset(bytes)
    const filename = `${hash16}.${ext}`
    await writeFile(join(imagesDir, filename), bytes)
    // Path is relative to where the .yaml file will be written (sibling of outputDir).
    // Use basename so absolute paths like "/out/design.assets" become "./design.assets/images/..."
    result.set(sceneHash, `./${basename(outputDir)}/images/${filename}`)
  }

  return result
}

/**
 * Read all image assets from `<assetsDir>/images/` and return a Map
 * of hash16 → raw bytes. The hash16 is extracted from the filename
 * (everything before the last dot).
 *
 * For use with `importSceneGraphFromYaml({ assets: readAssets(...) })`.
 */
export async function readAssets(assetsDir: string): Promise<Map<string, Uint8Array>> {
  const imagesDir = join(assetsDir, 'images')
  const result = new Map<string, Uint8Array>()

  let files: string[]
  try {
    files = await readdir(imagesDir)
  } catch {
    // Directory doesn't exist — no assets
    return result
  }

  for (const file of files) {
    const dotIdx = file.lastIndexOf('.')
    const hash16 = dotIdx >= 0 ? file.slice(0, dotIdx) : file
    const bytes = await readFile(join(imagesDir, file))
    result.set(hash16, new Uint8Array(bytes))
  }

  return result
}

/**
 * Remove image files from `<outputDir>/images/` that are not referenced
 * by any path in `referencedPaths`.
 *
 * TODO(V2): Call this after re-export to prune stale assets from previous runs.
 *
 * @param outputDir      Path to the design.assets directory.
 * @param referencedPaths  Set of relative paths still referenced by the YAML
 *                         (values from the Map returned by writeAssets).
 */
export async function pruneAssets(
  outputDir: string,
  referencedPaths: Set<string>
): Promise<void> {
  // TODO(V2): implement pruning of orphaned image files.
  //
  // Sketch implementation:
  //   const imagesDir = join(outputDir, 'images')
  //   const files = await readdir(imagesDir)
  //   for (const file of files) {
  //     const rel = `./${basename(outputDir)}/images/${file}`
  //     if (!referencedPaths.has(rel)) await unlink(join(imagesDir, file))
  //   }
  void outputDir
  void referencedPaths
}
