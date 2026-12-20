/** 已验证的主文档只能在原网页上调用固定的选择和定位操作。 */
import { z } from 'zod'
import type { WebContents } from 'electron'
import type { BrowserReferenceMethods } from '../../../../shared/browser/reference'
import { parseWebReferenceSource } from '../../../../protocol'
import type { BrowserTabRuntime } from '../../browser/runtime'

const id = z.string().min(1).max(4096)
const token = z.string().min(1).max(64)
const unit = z.number().min(0).max(1)
const point = z.object({ x: unit, y: unit })
const box = point.extend({ width: unit, height: unit })
  .refine(value => value.width > 0 && value.height > 0 && value.x + value.width <= 1 + Number.EPSILON &&
    value.y + value.height <= 1 + Number.EPSILON)
const level = z.number().int().min(-1).max(23)
const page = z.object({ lease: id, scopeId: id })
const pick = page.extend({ operation: token })
const selection = z.object({ mode: z.enum(['element', 'text', 'region']), from: point, to: point, level,
  pressed: token.optional(), box: box.optional(), masks: z.array(box).max(8).optional(), existingText: z.literal(true).optional() })

const schemas = {
  referenceStart: pick, referenceEnd: pick,
  referenceHit: pick.extend({ point, level, press: z.literal(true).optional() }),
  referenceRange: pick.extend({ from: point, to: point }),
  referenceNext: pick.extend({ point: point.optional(), direction: z.union([z.literal(-1), z.literal(1)]), level }),
  referenceScroll: pick.extend({ point, x: z.number().min(-2400).max(2400), y: z.number().min(-2400).max(2400) }),
  referenceCapture: pick.extend({ selection }),
  referenceReveal: pick.extend({ source: z.unknown(), candidate: token.optional() })
} satisfies Record<keyof BrowserReferenceMethods, z.ZodType>

export function isBrowserReferenceMethod(method: string): method is keyof BrowserReferenceMethods {
  return Object.hasOwn(schemas, method)
}

export function handleBrowserReference(runtime: BrowserTabRuntime, owner: WebContents, method: keyof BrowserReferenceMethods, raw: unknown) {
  if (method === 'referenceEnd') {
    const { lease, operation } = schemas[method].parse(raw)
    return runtime.endReference(owner, lease, operation)
  }
  const { lease, scopeId } = page.parse(raw)
  const { operations, tab, guest, window, check } = runtime.referenceContext(owner, lease, scopeId)
  switch (method) {
    case 'referenceStart': return operations.start(tab, guest, window, schemas[method].parse(raw).operation, check)
    case 'referenceHit': {
      const { operation, point, level, press } = schemas[method].parse(raw)
      return operations.hit(tab, guest, operation, point, level, press)
    }
    case 'referenceRange': {
      const { operation, from, to } = schemas[method].parse(raw)
      return operations.range(tab, guest, operation, from, to)
    }
    case 'referenceNext': {
      const { operation, point, direction, level } = schemas[method].parse(raw)
      return operations.next(tab, guest, operation, point, direction, level)
    }
    case 'referenceScroll': {
      const { operation, point, x, y } = schemas[method].parse(raw)
      return operations.scroll(tab, guest, operation, point, x, y)
    }
    case 'referenceCapture': {
      const { operation, selection } = schemas[method].parse(raw)
      return operations.capture(tab, guest, operation, selection)
    }
    case 'referenceReveal': {
      const { operation, source: value, candidate } = schemas[method].parse(raw)
      const source = parseWebReferenceSource(value)
      if (!source || source.viewId !== tab.state.referenceView || source.tabId !== tab.state.tabId)
        throw new Error('原网页实例已关闭或不可用')
      return operations.reveal(tab, guest, window, operation, source, candidate, check)
    }
  }
}
