import { defineCommand } from 'citty'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

import { ok, fail, dim, bold, printError } from '../format'

// Known node types from scene-graph.ts
const KNOWN_NODE_TYPES = new Set([
  'CANVAS', 'FRAME', 'RECTANGLE', 'ROUNDED_RECTANGLE', 'ELLIPSE',
  'TEXT', 'LINE', 'STAR', 'POLYGON', 'VECTOR', 'GROUP',
  'SECTION', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE',
  'CONNECTOR', 'SHAPE_WITH_TEXT'
])

const KNOWN_FILL_TYPES = new Set([
  'SOLID', 'GRADIENT_LINEAR', 'GRADIENT_RADIAL',
  'GRADIENT_ANGULAR', 'GRADIENT_DIAMOND', 'IMAGE'
])

const KNOWN_EFFECT_TYPES = new Set([
  'DROP_SHADOW', 'INNER_SHADOW', 'LAYER_BLUR', 'BACKGROUND_BLUR', 'FOREGROUND_BLUR'
])

const KNOWN_VARIABLE_TYPES = new Set(['COLOR', 'FLOAT', 'STRING', 'BOOLEAN'])

const COLOR_RE = /^#[0-9A-Fa-f]{8}$/

interface ValidationError {
  path: string
  message: string
}

export default defineCommand({
  meta: { description: 'Validate an open-pencil-yaml file for structure and referential integrity' },
  args: {
    file: { type: 'positional', description: 'Path to design.yaml file', required: true },
    json: { type: 'boolean', description: 'Output results as JSON' }
  },
  async run({ args }) {
    let raw: string
    try {
      raw = readFileSync(args.file, 'utf8')
    } catch (err) {
      printError(`Cannot read file: ${args.file}`)
      process.exit(1)
    }

    let doc: unknown
    try {
      doc = parse(raw)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (args.json) {
        console.log(JSON.stringify({ valid: false, errors: [{ path: '<root>', message: `YAML parse error: ${msg}` }] }))
      } else {
        console.error(fail(`YAML parse error: ${msg}`))
      }
      process.exit(1)
    }

    const errors: ValidationError[] = []
    const ctx = new ValidationContext(errors)
    validateDocument(doc, ctx)

    if (args.json) {
      console.log(JSON.stringify({ valid: errors.length === 0, errors }, null, 2))
    } else {
      printHuman(args.file, errors)
    }

    if (errors.length > 0) process.exit(1)
  }
})

// ─── Validation context ───────────────────────────────────────────────────────

class ValidationContext {
  /** All component IDs defined in the document (for referential integrity). */
  componentIds = new Set<string>()
  /** All variable IDs defined in variables section. */
  variableIds = new Set<string>()
  /** All node IDs seen (to detect duplicates). */
  nodeIds = new Set<string>()
  /** Deferred referential checks run after the full tree is collected. */
  private deferred: Array<() => void> = []

  constructor(public readonly errors: ValidationError[]) {}

  error(path: string, message: string): void {
    this.errors.push({ path, message })
  }

  defer(fn: () => void): void {
    this.deferred.push(fn)
  }

  runDeferred(): void {
    for (const fn of this.deferred) fn()
  }
}

// ─── Document validator ───────────────────────────────────────────────────────

function validateDocument(doc: unknown, ctx: ValidationContext): void {
  if (!isObject(doc)) {
    ctx.error('<root>', 'Document must be a YAML mapping (object)')
    return
  }

  // Required header fields
  requireString(doc, 'format', '<root>', ctx)
  if ((doc as Record<string, unknown>).format !== 'open-pencil-yaml') {
    ctx.error('<root>.format', `Must be "open-pencil-yaml", got "${(doc as Record<string, unknown>).format}"`)
  }

  requireNumber(doc, 'version', '<root>', ctx)
  if ((doc as Record<string, unknown>).version !== 1) {
    ctx.error('<root>.version', `Must be 1, got ${(doc as Record<string, unknown>).version}`)
  }

  requireString(doc, 'name', '<root>', ctx)

  const d = doc as Record<string, unknown>

  // Collect component IDs first (so node validation can reference them)
  if (d.components !== undefined) {
    if (!Array.isArray(d.components)) {
      ctx.error('<root>.components', 'Must be an array')
    } else {
      for (const comp of d.components) {
        if (isObject(comp) && typeof (comp as Record<string, unknown>).id === 'string') {
          ctx.componentIds.add((comp as Record<string, unknown>).id as string)
        }
      }
    }
  }

  // Collect variable IDs
  if (d.variables !== undefined) {
    validateVariablesSection(d.variables, '<root>.variables', ctx)
  }

  // Validate components array (full structural check)
  if (Array.isArray(d.components)) {
    d.components.forEach((comp, i) => validateNode(comp, `<root>.components[${i}]`, ctx))
  }

  // Validate pages
  if (!Array.isArray(d.pages) || d.pages.length === 0) {
    ctx.error('<root>.pages', 'Must be a non-empty array')
  } else {
    d.pages.forEach((page, i) => validatePage(page, `<root>.pages[${i}]`, ctx))
  }

  // Run deferred referential integrity checks
  ctx.runDeferred()
}

// ─── Page validator ───────────────────────────────────────────────────────────

function validatePage(page: unknown, path: string, ctx: ValidationContext): void {
  if (!isObject(page)) { ctx.error(path, 'Page must be an object'); return }
  requireString(page, 'id', path, ctx)
  requireString(page, 'name', path, ctx)

  const p = page as Record<string, unknown>
  if (p.background !== undefined) validateColor(p.background, `${path}.background`, ctx)
  if (p.children !== undefined) {
    if (!Array.isArray(p.children)) {
      ctx.error(`${path}.children`, 'Must be an array')
    } else {
      p.children.forEach((child, i) => validateNode(child, `${path}.children[${i}]`, ctx))
    }
  }
}

// ─── Node validator ───────────────────────────────────────────────────────────

function validateNode(node: unknown, path: string, ctx: ValidationContext): void {
  if (!isObject(node)) { ctx.error(path, 'Node must be an object'); return }
  const n = node as Record<string, unknown>

  requireString(node, 'id', path, ctx)
  requireString(node, 'type', path, ctx)
  requireString(node, 'name', path, ctx)

  const id = n.id as string
  if (typeof id === 'string') {
    if (ctx.nodeIds.has(id)) {
      ctx.error(`${path}.id`, `Duplicate node ID "${id}"`)
    } else {
      ctx.nodeIds.add(id)
    }
  }

  const type = n.type as string
  if (typeof type === 'string' && !KNOWN_NODE_TYPES.has(type)) {
    ctx.error(`${path}.type`, `Unknown node type "${type}"`)
  }

  // Numeric fields
  for (const key of ['x', 'y', 'width', 'height', 'rotation', 'opacity', 'cornerRadius',
    'cornerSmoothing', 'layoutGrow', 'strokeMiterLimit', 'fontSize', 'fontWeight',
    'letterSpacing', 'pointCount', 'starInnerRadius'] as const) {
    if (n[key] !== undefined && typeof n[key] !== 'number') {
      ctx.error(`${path}.${key}`, `Must be a number, got ${typeof n[key]}`)
    }
  }

  // Boolean fields
  for (const key of ['visible', 'locked', 'clipsContent', 'isMask', 'italic',
    'independentStrokeWeights', 'strokesIncludedInLayout', 'itemReverseZIndex',
    'expanded', 'autoRename'] as const) {
    if (n[key] !== undefined && typeof n[key] !== 'boolean') {
      ctx.error(`${path}.${key}`, `Must be a boolean, got ${typeof n[key]}`)
    }
  }

  // Fills
  if (n.fills !== undefined) {
    if (!Array.isArray(n.fills)) {
      ctx.error(`${path}.fills`, 'Must be an array')
    } else {
      n.fills.forEach((f, i) => validateFill(f, `${path}.fills[${i}]`, ctx))
    }
  }

  // Strokes
  if (n.strokes !== undefined) {
    if (!Array.isArray(n.strokes)) {
      ctx.error(`${path}.strokes`, 'Must be an array')
    } else {
      n.strokes.forEach((s, i) => validateStroke(s, `${path}.strokes[${i}]`, ctx))
    }
  }

  // Effects
  if (n.effects !== undefined) {
    if (!Array.isArray(n.effects)) {
      ctx.error(`${path}.effects`, 'Must be an array')
    } else {
      n.effects.forEach((e, i) => validateEffect(e, `${path}.effects[${i}]`, ctx))
    }
  }

  // Layout
  if (n.layout !== undefined) validateLayout(n.layout, `${path}.layout`, ctx)

  // Referential integrity: componentId
  if (n.componentId !== undefined) {
    if (typeof n.componentId !== 'string') {
      ctx.error(`${path}.componentId`, 'Must be a string')
    } else {
      const ref = n.componentId
      ctx.defer(() => {
        if (!ctx.componentIds.has(ref)) {
          ctx.error(`${path}.componentId`, `References unknown component "${ref}"`)
        }
      })
    }
  }

  // Referential integrity: boundVariables
  if (n.boundVariables !== undefined) {
    if (!isObject(n.boundVariables)) {
      ctx.error(`${path}.boundVariables`, 'Must be an object')
    } else {
      for (const [field, varId] of Object.entries(n.boundVariables as Record<string, unknown>)) {
        if (typeof varId !== 'string') {
          ctx.error(`${path}.boundVariables["${field}"]`, 'Must be a string variable ID')
        } else {
          const id = varId
          ctx.defer(() => {
            if (!ctx.variableIds.has(id)) {
              ctx.error(`${path}.boundVariables["${field}"]`, `References unknown variable "${id}"`)
            }
          })
        }
      }
    }
  }

  // Recurse into children
  if (n.children !== undefined) {
    if (!Array.isArray(n.children)) {
      ctx.error(`${path}.children`, 'Must be an array')
    } else {
      n.children.forEach((child, i) => validateNode(child, `${path}.children[${i}]`, ctx))
    }
  }
}

// ─── Fill / Stroke / Effect validators ───────────────────────────────────────

function validateFill(fill: unknown, path: string, ctx: ValidationContext): void {
  if (!isObject(fill)) { ctx.error(path, 'Fill must be an object'); return }
  const f = fill as Record<string, unknown>
  requireString(fill, 'type', path, ctx)
  if (typeof f.type === 'string' && !KNOWN_FILL_TYPES.has(f.type)) {
    ctx.error(`${path}.type`, `Unknown fill type "${f.type}"`)
  }
  if (f.color !== undefined) validateColor(f.color, `${path}.color`, ctx)
  if (f.gradientStops !== undefined) {
    if (!Array.isArray(f.gradientStops)) {
      ctx.error(`${path}.gradientStops`, 'Must be an array')
    } else {
      f.gradientStops.forEach((s: unknown, i: number) => {
        if (!isObject(s)) { ctx.error(`${path}.gradientStops[${i}]`, 'Must be an object'); return }
        const stop = s as Record<string, unknown>
        if (stop.color !== undefined) validateColor(stop.color, `${path}.gradientStops[${i}].color`, ctx)
        if (typeof stop.position !== 'number') {
          ctx.error(`${path}.gradientStops[${i}].position`, 'Must be a number')
        }
      })
    }
  }
}

function validateStroke(stroke: unknown, path: string, ctx: ValidationContext): void {
  if (!isObject(stroke)) { ctx.error(path, 'Stroke must be an object'); return }
  const s = stroke as Record<string, unknown>
  requireColor(s, 'color', path, ctx)
}

function validateEffect(effect: unknown, path: string, ctx: ValidationContext): void {
  if (!isObject(effect)) { ctx.error(path, 'Effect must be an object'); return }
  const e = effect as Record<string, unknown>
  requireString(effect, 'type', path, ctx)
  if (typeof e.type === 'string' && !KNOWN_EFFECT_TYPES.has(e.type)) {
    ctx.error(`${path}.type`, `Unknown effect type "${e.type}"`)
  }
  if (e.color !== undefined) validateColor(e.color, `${path}.color`, ctx)
}

function validateLayout(layout: unknown, path: string, ctx: ValidationContext): void {
  if (!isObject(layout)) { ctx.error(path, 'Layout must be an object'); return }
  const l = layout as Record<string, unknown>
  if (typeof l.mode !== 'string' || !['HORIZONTAL', 'VERTICAL'].includes(l.mode)) {
    ctx.error(`${path}.mode`, `Must be "HORIZONTAL" or "VERTICAL"`)
  }
}

// ─── Variables section validator ──────────────────────────────────────────────

function validateVariablesSection(vars: unknown, path: string, ctx: ValidationContext): void {
  if (!isObject(vars)) { ctx.error(path, 'variables must be an object'); return }
  const v = vars as Record<string, unknown>
  if (!Array.isArray(v.collections)) {
    ctx.error(`${path}.collections`, 'Must be an array')
    return
  }
  v.collections.forEach((col: unknown, i: number) => {
    const p = `${path}.collections[${i}]`
    if (!isObject(col)) { ctx.error(p, 'Must be an object'); return }
    requireString(col, 'id', p, ctx)
    requireString(col, 'name', p, ctx)
    const c = col as Record<string, unknown>
    if (!Array.isArray(c.modes)) {
      ctx.error(`${p}.modes`, 'Must be an array')
    }
    if (!Array.isArray(c.variables)) {
      ctx.error(`${p}.variables`, 'Must be an array')
    } else {
      c.variables.forEach((variable: unknown, j: number) => {
        const vp = `${p}.variables[${j}]`
        if (!isObject(variable)) { ctx.error(vp, 'Must be an object'); return }
        requireString(variable, 'id', vp, ctx)
        requireString(variable, 'name', vp, ctx)
        requireString(variable, 'type', vp, ctx)
        const vv = variable as Record<string, unknown>
        if (typeof vv.type === 'string' && !KNOWN_VARIABLE_TYPES.has(vv.type)) {
          ctx.error(`${vp}.type`, `Unknown variable type "${vv.type}"`)
        }
        if (typeof vv.id === 'string') ctx.variableIds.add(vv.id)
        if (!isObject(vv.values)) ctx.error(`${vp}.values`, 'Must be an object')
      })
    }
  })
}

// ─── Primitive helpers ────────────────────────────────────────────────────────

function validateColor(value: unknown, path: string, ctx: ValidationContext): void {
  if (typeof value !== 'string' || !COLOR_RE.test(value)) {
    ctx.error(path, `Must be an 8-char hex color (#RRGGBBAA), got ${JSON.stringify(value)}`)
  }
}

function requireString(obj: unknown, key: string, parentPath: string, ctx: ValidationContext): void {
  const val = (obj as Record<string, unknown>)[key]
  if (typeof val !== 'string') {
    ctx.error(`${parentPath}.${key}`, `Required string field missing or wrong type (got ${typeof val})`)
  }
}

function requireNumber(obj: unknown, key: string, parentPath: string, ctx: ValidationContext): void {
  const val = (obj as Record<string, unknown>)[key]
  if (typeof val !== 'number') {
    ctx.error(`${parentPath}.${key}`, `Required number field missing or wrong type (got ${typeof val})`)
  }
}

function requireColor(obj: Record<string, unknown>, key: string, parentPath: string, ctx: ValidationContext): void {
  const val = obj[key]
  if (val === undefined) {
    ctx.error(`${parentPath}.${key}`, 'Required color field missing')
  } else {
    validateColor(val, `${parentPath}.${key}`, ctx)
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ─── Human-readable output ────────────────────────────────────────────────────

function printHuman(file: string, errors: ValidationError[]): void {
  if (errors.length === 0) {
    console.log(ok(`${file}`) + dim('  valid open-pencil-yaml v1'))
    return
  }

  console.log(fail(`${file}`) + dim(`  ${errors.length} error${errors.length !== 1 ? 's' : ''}`))
  console.log('')
  for (const e of errors) {
    console.log(`  ${bold(e.path)}`)
    console.log(`    ${e.message}`)
  }
  console.log('')
}
