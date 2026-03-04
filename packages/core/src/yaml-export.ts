/**
 * yaml-export.ts — SceneGraph → YAML serializer (V1: export only).
 *
 * Produces a human-readable, Git-diffable YAML document in the
 * open-pencil-yaml v1 format, validated by yaml-schema.json.
 *
 * Usage:
 *   const { yaml, assets } = await exportSceneGraphToYaml(graph)
 *   // write yaml string to design.yaml
 *   // pass assets to writeAssets() from yaml-assets.ts to write design.assets/
 */

import { stringify } from 'yaml'

import { colorToHex } from './color'
import { DEFAULT_STROKE_MITER_LIMIT } from './constants'

import type {
  SceneGraph,
  SceneNode,
  Fill,
  Stroke,
  Effect,
  VectorNetwork,
  StyleRun,
  VariableType
} from './scene-graph'
import type { Color, Matrix } from './types'

// ─── Color ───────────────────────────────────────────────────────────────────

/** Convert {r,g,b,a} (0-1 range) to 8-char #RRGGBBAA uppercase hex. */
function hex8(color: Color): string {
  const rgb = colorToHex(color) // #RRGGBB from culori
  const a = Math.min(255, Math.round(color.a * 255))
    .toString(16)
    .padStart(2, '0')
    .toUpperCase()
  return `${rgb}${a}`
}

// ─── Gradient transform (Matrix → YAML 2x3 array) ────────────────────────────

function matToArray(m: Matrix): [[number, number, number], [number, number, number]] {
  return [
    [m.m00, m.m01, m.m02],
    [m.m10, m.m11, m.m12]
  ]
}

// ─── Content-addressed hash (first 16 hex chars of SHA-256) ─────────────────
// Uses crypto.subtle — available in browsers, Node 18+, and Bun.
// Intentionally NOT imported from yaml-assets.ts to avoid pulling node:crypto
// into the browser bundle.

async function hashAsset16(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16)
}

// ─── Image extension detection (mirrors yaml-assets.ts, kept local) ──────────

function imageExt(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return 'png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return 'webp'
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'gif'
  return 'bin'
}

// ─── Number rounding (3 decimal places for SVG coordinates) ──────────────────

function r3(v: number): number {
  return Math.round(v * 1000) / 1000
}

// ─── SVG path from VectorNetwork ─────────────────────────────────────────────

/**
 * Trace a closed loop (array of segment indices) through the VectorNetwork
 * and return the SVG path commands (without the closing Z).
 */
function traceLoop(segIndices: number[], vn: VectorNetwork): string {
  if (segIndices.length === 0) return ''
  const firstSeg = vn.segments[segIndices[0]]
  if (!firstSeg) return ''

  let prevIdx = firstSeg.start
  const v0 = vn.vertices[prevIdx]
  if (!v0) return ''

  const parts = [`M${r3(v0.x)},${r3(v0.y)}`]

  for (const si of segIndices) {
    const seg = vn.segments[si]
    if (!seg) continue

    // Determine traversal direction: which end connects to the previous vertex
    const fwd = seg.start === prevIdx
    const nextIdx = fwd ? seg.end : seg.start
    const cur = vn.vertices[prevIdx]
    const nxt = vn.vertices[nextIdx]
    if (!cur || !nxt) continue

    // When reversed, swap tangents (tangentEnd → start side, tangentStart → end side)
    const ts = fwd ? seg.tangentStart : seg.tangentEnd
    const te = fwd ? seg.tangentEnd : seg.tangentStart

    const isLine = ts.x === 0 && ts.y === 0 && te.x === 0 && te.y === 0
    if (isLine) {
      parts.push(`L${r3(nxt.x)},${r3(nxt.y)}`)
    } else {
      // Cubic bezier: cp1 = cur + tangentStart, cp2 = nxt + tangentEnd
      parts.push(
        `C${r3(cur.x + ts.x)},${r3(cur.y + ts.y)} ` +
          `${r3(nxt.x + te.x)},${r3(nxt.y + te.y)} ` +
          `${r3(nxt.x)},${r3(nxt.y)}`
      )
    }

    prevIdx = nextIdx
  }

  return parts.join(' ')
}

function vectorNetworkToSvgPath(vn: VectorNetwork): string {
  if (!vn.vertices.length || !vn.segments.length) return ''

  const paths: string[] = []

  if (vn.regions?.length) {
    for (const region of vn.regions) {
      for (const loop of region.loops) {
        const traced = traceLoop(loop, vn)
        if (traced) paths.push(`${traced} Z`)
      }
    }
  } else {
    // No regions: each segment is an independent open path
    for (let i = 0; i < vn.segments.length; i++) {
      const traced = traceLoop([i], vn)
      if (traced) paths.push(traced)
    }
  }

  return paths.join(' ')
}

// ─── Fill serializer ─────────────────────────────────────────────────────────

function serializeFill(fill: Fill, imagePaths: Map<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = { type: fill.type }

  if (!fill.visible) out.visible = false
  if (fill.blendMode && fill.blendMode !== 'NORMAL') out.blendMode = fill.blendMode

  if (fill.type === 'SOLID') {
    out.color = hex8(fill.color)
    if (fill.opacity !== 1) out.opacity = fill.opacity
  } else if (fill.type.startsWith('GRADIENT')) {
    if (fill.gradientStops) {
      out.gradientStops = fill.gradientStops.map((s) => ({
        position: s.position,
        color: hex8(s.color)
      }))
    }
    if (fill.gradientTransform) out.gradientTransform = matToArray(fill.gradientTransform)
    if (fill.opacity !== 1) out.opacity = fill.opacity
  } else if (fill.type === 'IMAGE') {
    const path = fill.imageHash ? imagePaths.get(fill.imageHash) : undefined
    out.src = path ?? './design.assets/images/unknown.bin'
    out.scaleMode = fill.imageScaleMode ?? 'FILL'
    if (fill.imageTransform) out.imageTransform = matToArray(fill.imageTransform)
    if (fill.opacity !== 1) out.opacity = fill.opacity
  }

  return out
}

// ─── Stroke serializer ───────────────────────────────────────────────────────

function serializeStroke(stroke: Stroke): Record<string, unknown> {
  const out: Record<string, unknown> = { color: hex8(stroke.color) }
  if (stroke.weight !== 1) out.weight = stroke.weight
  if (stroke.opacity !== 1) out.opacity = stroke.opacity
  if (!stroke.visible) out.visible = false
  if (stroke.align !== 'CENTER') out.align = stroke.align
  if (stroke.cap && stroke.cap !== 'NONE') out.cap = stroke.cap
  if (stroke.join && stroke.join !== 'MITER') out.join = stroke.join
  if (stroke.dashPattern && stroke.dashPattern.length > 0) out.dashPattern = stroke.dashPattern
  return out
}

// ─── Effect serializer ───────────────────────────────────────────────────────

function serializeEffect(effect: Effect): Record<string, unknown> {
  const out: Record<string, unknown> = { type: effect.type }
  if (!effect.visible) out.visible = false

  if (effect.type === 'DROP_SHADOW' || effect.type === 'INNER_SHADOW') {
    out.color = hex8(effect.color)
    out.offset = { x: effect.offset.x, y: effect.offset.y }
    out.radius = effect.radius
    if (effect.spread !== 0) out.spread = effect.spread
    if (effect.blendMode && effect.blendMode !== 'NORMAL') out.blendMode = effect.blendMode
  } else {
    // LAYER_BLUR, BACKGROUND_BLUR, FOREGROUND_BLUR
    out.radius = effect.radius
  }

  return out
}

// ─── Auto Layout serializer ───────────────────────────────────────────────────

function serializeLayout(node: SceneNode): Record<string, unknown> | null {
  if (node.layoutMode === 'NONE') return null

  const out: Record<string, unknown> = { mode: node.layoutMode }
  if (node.layoutWrap === 'WRAP') out.wrap = true
  if (node.itemSpacing !== 0) out.gap = node.itemSpacing
  if (node.counterAxisSpacing !== 0) out.counterAxisSpacing = node.counterAxisSpacing
  if (node.primaryAxisAlign !== 'MIN') out.primaryAxisAlign = node.primaryAxisAlign
  if (node.counterAxisAlign !== 'MIN') out.counterAxisAlign = node.counterAxisAlign
  if (node.primaryAxisSizing !== 'FIXED') out.primaryAxisSizing = node.primaryAxisSizing
  if (node.counterAxisSizing !== 'FIXED') out.counterAxisSizing = node.counterAxisSizing

  const { paddingTop: pt, paddingRight: pr, paddingBottom: pb, paddingLeft: pl } = node
  if (pt !== 0 || pr !== 0 || pb !== 0 || pl !== 0) {
    out.padding = { top: pt, right: pr, bottom: pb, left: pl }
  }

  if (node.counterAxisAlignContent !== 'AUTO') {
    out.counterAxisAlignContent = node.counterAxisAlignContent
  }
  if (node.strokesIncludedInLayout) out.strokesIncludedInLayout = true

  return out
}

// ─── StyleRun serializer ─────────────────────────────────────────────────────

function serializeStyleRun(run: StyleRun): Record<string, unknown> {
  const out: Record<string, unknown> = { start: run.start, length: run.length }
  const s = run.style
  if (!s || Object.keys(s).length === 0) return out

  const style: Record<string, unknown> = {}
  if (s.fontFamily !== undefined) style.fontFamily = s.fontFamily
  if (s.fontWeight !== undefined) style.fontWeight = s.fontWeight
  if (s.italic) style.italic = s.italic
  if (s.fontSize !== undefined) style.fontSize = s.fontSize
  if (s.textDecoration && s.textDecoration !== 'NONE') style.textDecoration = s.textDecoration
  if (s.lineHeight !== undefined) style.lineHeight = s.lineHeight
  if (s.letterSpacing !== undefined && s.letterSpacing !== 0) {
    style.letterSpacing = s.letterSpacing
  }
  if (Object.keys(style).length > 0) out.style = style
  return out
}

// ─── VectorNetwork serializer (structured, lossless) ─────────────────────────

function serializeVectorNetwork(vn: VectorNetwork): Record<string, unknown> {
  return {
    vertices: vn.vertices.map((v) => {
      const out: Record<string, unknown> = { x: r3(v.x), y: r3(v.y) }
      if (v.cornerRadius && v.cornerRadius !== 0) out.cornerRadius = v.cornerRadius
      if (v.handleMirroring && v.handleMirroring !== 'NONE') {
        out.handleMirroring = v.handleMirroring
      }
      return out
    }),
    segments: vn.segments.map((s) => {
      const out: Record<string, unknown> = { start: s.start, end: s.end }
      if (s.tangentStart.x !== 0 || s.tangentStart.y !== 0) {
        out.tangentStart = { x: r3(s.tangentStart.x), y: r3(s.tangentStart.y) }
      }
      if (s.tangentEnd.x !== 0 || s.tangentEnd.y !== 0) {
        out.tangentEnd = { x: r3(s.tangentEnd.x), y: r3(s.tangentEnd.y) }
      }
      return out
    }),
    ...(vn.regions?.length ? { regions: vn.regions } : {})
  }
}

// ─── Node serializer ─────────────────────────────────────────────────────────

/**
 * Serialize a SceneNode to a plain object in canonical property order:
 *   id → type → name → x/y/width/height → layout → fills → strokes → effects → children
 *
 * Properties at their default values are elided to minimize diff noise.
 */
function serializeNode(
  node: SceneNode,
  graph: SceneGraph,
  imagePaths: Map<string, string>,
  componentIds: Set<string>
): Record<string, unknown> {
  const out: Record<string, unknown> = {}

  // Identification
  out.id = node.id
  out.type = node.type
  out.name = node.name

  // Geometry (x=0 and y=0 are elided)
  if (node.x !== 0) out.x = node.x
  if (node.y !== 0) out.y = node.y
  out.width = node.width
  out.height = node.height
  if (node.rotation !== 0) out.rotation = r3(node.rotation)

  // Visibility / blend
  if (!node.visible) out.visible = false
  if (node.locked) out.locked = true
  if (node.opacity !== 1) out.opacity = node.opacity
  // PASS_THROUGH is the internal default for groups/instances; elide both PASS_THROUGH and NORMAL
  if (node.blendMode !== 'NORMAL' && node.blendMode !== 'PASS_THROUGH') {
    out.blendMode = node.blendMode
  }
  if (node.clipsContent) out.clipsContent = true
  if (node.isMask) {
    out.isMask = true
    out.maskType = node.maskType
  }

  // Corner radius
  if (node.independentCorners) {
    if (node.topLeftRadius !== 0) out.topLeftRadius = node.topLeftRadius
    if (node.topRightRadius !== 0) out.topRightRadius = node.topRightRadius
    if (node.bottomRightRadius !== 0) out.bottomRightRadius = node.bottomRightRadius
    if (node.bottomLeftRadius !== 0) out.bottomLeftRadius = node.bottomLeftRadius
  } else if (node.cornerRadius !== 0) {
    out.cornerRadius = node.cornerRadius
  }
  if (node.cornerSmoothing !== 0) out.cornerSmoothing = node.cornerSmoothing

  // Auto Layout
  const layout = serializeLayout(node)
  if (layout) out.layout = layout

  // Layout child positioning
  if (node.layoutPositioning !== 'AUTO') out.layoutPositioning = node.layoutPositioning
  if (node.layoutGrow !== 0) out.layoutGrow = node.layoutGrow
  if (node.layoutAlignSelf !== 'AUTO') out.layoutAlignSelf = node.layoutAlignSelf

  // Size constraints
  if (node.minWidth !== null) out.minWidth = node.minWidth
  if (node.maxWidth !== null) out.maxWidth = node.maxWidth
  if (node.minHeight !== null) out.minHeight = node.minHeight
  if (node.maxHeight !== null) out.maxHeight = node.maxHeight

  // Resize constraints (default is MIN for both)
  if (node.horizontalConstraint !== 'MIN') out.horizontalConstraint = node.horizontalConstraint
  if (node.verticalConstraint !== 'MIN') out.verticalConstraint = node.verticalConstraint

  // Fills
  if (node.fills.length > 0) {
    out.fills = node.fills.map((f) => serializeFill(f, imagePaths))
  }

  // Strokes
  if (node.strokes.length > 0) {
    out.strokes = node.strokes.map(serializeStroke)
  }
  if (node.independentStrokeWeights) {
    out.independentStrokeWeights = true
    out.borderTopWeight = node.borderTopWeight
    out.borderRightWeight = node.borderRightWeight
    out.borderBottomWeight = node.borderBottomWeight
    out.borderLeftWeight = node.borderLeftWeight
  }
  if (node.strokeCap !== 'NONE') out.strokeCap = node.strokeCap
  if (node.strokeJoin !== 'MITER') out.strokeJoin = node.strokeJoin
  if (node.strokeMiterLimit !== DEFAULT_STROKE_MITER_LIMIT) {
    out.strokeMiterLimit = node.strokeMiterLimit
  }
  if (node.dashPattern?.length > 0) out.dashPattern = node.dashPattern

  // Effects
  if (node.effects.length > 0) {
    out.effects = node.effects.map(serializeEffect)
  }

  // ── TEXT properties ──────────────────────────────────────────────────────
  if (node.type === 'TEXT' || node.type === 'SHAPE_WITH_TEXT') {
    out.text = node.text
    out.fontSize = node.fontSize
    out.fontFamily = node.fontFamily
    out.fontWeight = node.fontWeight
    if (node.italic) out.italic = true
    if (node.textAlignHorizontal !== 'LEFT') out.textAlignHorizontal = node.textAlignHorizontal
    if (node.textAlignVertical !== 'TOP') out.textAlignVertical = node.textAlignVertical
    if (node.textAutoResize !== 'NONE') out.textAutoResize = node.textAutoResize
    if (node.textCase !== 'ORIGINAL') out.textCase = node.textCase
    if (node.textDecoration !== 'NONE') out.textDecoration = node.textDecoration
    if (node.lineHeight !== null) out.lineHeight = node.lineHeight
    if (node.letterSpacing !== 0) out.letterSpacing = node.letterSpacing
    if (node.maxLines !== null) out.maxLines = node.maxLines
    if (node.textTruncation !== 'DISABLED') out.textTruncation = node.textTruncation
    if (node.styleRuns.length > 0) out.styleRuns = node.styleRuns.map(serializeStyleRun)
  }

  // ── VECTOR path ──────────────────────────────────────────────────────────
  if (node.type === 'VECTOR' && node.vectorNetwork) {
    const svgPath = vectorNetworkToSvgPath(node.vectorNetwork)
    if (svgPath) out.path = svgPath
    const firstRegion = node.vectorNetwork.regions?.[0]
    if (firstRegion) out.fillRule = firstRegion.windingRule
    out.vectorNetwork = serializeVectorNetwork(node.vectorNetwork)
  }

  // ── Arc data (ELLIPSE) ───────────────────────────────────────────────────
  if (node.type === 'ELLIPSE' && node.arcData) {
    const { startingAngle, endingAngle, innerRadius } = node.arcData
    // Skip if it's a full circle with no hole (default arc state)
    const isFullCircle =
      Math.abs(endingAngle - startingAngle - Math.PI * 2) < 0.001 && innerRadius < 0.001
    if (!isFullCircle) {
      out.arcData = { startingAngle, endingAngle, innerRadius }
    }
  }

  // ── Star / Polygon ───────────────────────────────────────────────────────
  if (node.type === 'STAR') {
    out.pointCount = node.pointCount
    // Default starInnerRadius is 0.38 (createDefaultNode uses 0.38)
    if (Math.abs(node.starInnerRadius - 0.38) > 0.001) out.starInnerRadius = node.starInnerRadius
  }
  if (node.type === 'POLYGON') {
    out.pointCount = node.pointCount
  }

  // ── Component instance ───────────────────────────────────────────────────
  if (node.type === 'INSTANCE' && node.componentId) {
    out.componentId = node.componentId
    if (node.overrides && Object.keys(node.overrides).length > 0) {
      out.overrides = node.overrides
    }
  }

  // ── Misc flags (elide at defaults) ──────────────────────────────────────
  if (node.itemReverseZIndex) out.itemReverseZIndex = true
  // expanded default is true; only write when explicitly collapsed
  if (!node.expanded) out.expanded = false
  // autoRename default is true
  if (!node.autoRename) out.autoRename = false

  // Variable bindings
  if (node.boundVariables && Object.keys(node.boundVariables).length > 0) {
    out.boundVariables = { ...node.boundVariables }
  }

  // Children (recurse; skip hoisted component definitions)
  const children = graph.getChildren(node.id).filter((c) => !componentIds.has(c.id))
  if (children.length > 0) {
    out.children = children.map((c) => serializeNode(c, graph, imagePaths, componentIds))
  }

  return out
}

// ─── Page serializer ─────────────────────────────────────────────────────────

function serializePage(
  page: SceneNode,
  graph: SceneGraph,
  imagePaths: Map<string, string>,
  componentIds: Set<string>
): Record<string, unknown> {
  const out: Record<string, unknown> = { id: page.id, name: page.name }

  // Canvas background from its first solid fill (if any)
  const bgFill = page.fills.find((f) => f.type === 'SOLID' && f.visible)
  if (bgFill) out.background = hex8(bgFill.color)

  // Children: top-level frames, excluding hoisted component definitions
  const children = graph.getChildren(page.id).filter((c) => !componentIds.has(c.id))
  if (children.length > 0) {
    out.children = children.map((c) => serializeNode(c, graph, imagePaths, componentIds))
  }

  return out
}

// ─── Variables serializer ────────────────────────────────────────────────────

function serializeVariableValue(value: unknown, type: VariableType): unknown {
  if (type === 'COLOR' && value && typeof value === 'object' && 'r' in value) {
    return hex8(value as Color)
  }
  // Alias reference
  if (typeof value === 'object' && value !== null && 'aliasId' in value) {
    return { alias: (value as { aliasId: string }).aliasId }
  }
  return value
}

function serializeVariables(graph: SceneGraph): Record<string, unknown> {
  const collections = [...graph.variableCollections.values()].map((col) => {
    const variables = graph.getVariablesForCollection(col.id).map((v) => {
      const out: Record<string, unknown> = { id: v.id, name: v.name, type: v.type }
      if (v.description) out.description = v.description
      if (v.hiddenFromPublishing) out.hiddenFromPublishing = true

      const values: Record<string, unknown> = {}
      for (const [modeId, val] of Object.entries(v.valuesByMode)) {
        values[modeId] = serializeVariableValue(val, v.type)
      }
      out.values = values

      return out
    })

    return {
      id: col.id,
      name: col.name,
      defaultModeId: col.defaultModeId,
      modes: col.modes.map((m) => ({ id: m.modeId, name: m.name })),
      variables
    }
  })

  return { collections }
}

// ─── Main export function ─────────────────────────────────────────────────────

export interface ExportYamlOptions {
  /** Export only this page (by ID). Default: all pages. */
  pageId?: string
  /** Basename of the assets directory written alongside the YAML file.
   *  Used to construct relative image paths in the output.
   *  Default: "design.assets" */
  assetsDirName?: string
}

/**
 * Serialize a SceneGraph to an open-pencil-yaml v1 document.
 *
 * @param graph  The SceneGraph to serialize.
 * @param options  Optional: pageId to export a single page, assetsDirName for image paths.
 * @returns
 *   - `yaml`:   UTF-8 string — write this to design.yaml
 *   - `assets`: Raw image bytes keyed by SceneGraph image hash.
 *               Pass to writeAssets() from yaml-assets.ts to write design.assets/images/
 */
export async function exportSceneGraphToYaml(
  graph: SceneGraph,
  options: ExportYamlOptions = {}
): Promise<{ yaml: string; assets: Map<string, Uint8Array> }> {
  const assetsDirName = options.assetsDirName ?? 'design.assets'

  // Pre-compute image paths so serializeFill can reference them inline
  const imagePaths = new Map<string, string>()
  for (const [hash, bytes] of graph.images) {
    const hash16 = await hashAsset16(bytes)
    const ext = imageExt(bytes)
    imagePaths.set(hash, `./${assetsDirName}/images/${hash16}.${ext}`)
  }

  // Collect all COMPONENT node IDs across the entire graph (for hoisting)
  const componentIds = new Set<string>()
  for (const node of graph.getAllNodes()) {
    if (node.type === 'COMPONENT') componentIds.add(node.id)
  }

  // Root document object (keys in canonical order)
  const docName = graph.getNode(graph.rootId)?.name ?? 'Untitled'
  const root: Record<string, unknown> = {
    format: 'open-pencil-yaml',
    version: 1,
    name: docName
  }

  // Variables section (omit if empty)
  if (graph.variableCollections.size > 0) {
    root.variables = serializeVariables(graph)
  }

  // Components section: hoisted COMPONENT node definitions
  const componentNodes = [...componentIds]
    .map((id) => graph.getNode(id))
    .filter((n): n is SceneNode => n !== undefined)
  if (componentNodes.length > 0) {
    root.components = componentNodes.map((c) => serializeNode(c, graph, imagePaths, componentIds))
  }

  // Pages section
  const allPages = graph.getPages()
  const pages = options.pageId ? allPages.filter((p) => p.id === options.pageId) : allPages
  root.pages = pages.map((p) => serializePage(p, graph, imagePaths, componentIds))

  // Stringify to YAML.
  // No defaultStringType: let the library auto-quote only when necessary
  // (strings with special chars, reserved words, etc.). Keys stay unquoted.
  const body = stringify(root, { lineWidth: 100 })

  const header =
    `# open-pencil-yaml v1\n` +
    `# Schema: packages/core/src/yaml-schema.json\n` +
    `# Generated by openpencil export-yaml — do not edit the format/version fields.\n\n`

  return { yaml: header + body, assets: graph.images }
}
