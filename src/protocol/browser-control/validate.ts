/** 两端对工具输入和桌面往返共用同一白名单。 */
import { BROWSER_ACTIONS, type BrowserStep, type BrowserCommand, type BrowserReply, type BrowserRequest } from './contract'

const validId = (x: unknown): x is string => typeof x === 'string' && /^[\w-]{1,100}$/.test(x)
const object = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x)
const only = (value: object, ...keys: string[]) => Object.keys(value).every(k => keys.includes(k))
const short = (s: unknown, max: number): s is string => typeof s === 'string' && s.length > 0 && s.length <= max
export const browserTargetPattern = '^(visible|selected|ref:[1-9][0-9]{0,2}|page:[a-f0-9]{12}|link:[1-9][0-9]?|tab:[a-zA-Z0-9_-]{1,100})$'
const target = new RegExp(browserTargetPattern)
const control = (x: unknown) => typeof x === 'number' && Number.isInteger(x) && x > 0 && x <= 80
function step(x: unknown): x is BrowserStep {
  if (!object(x) || !control(x.control)) return false
  if (x.op === 'check') return only(x, 'op', 'control', 'checked') && typeof x.checked === 'boolean'
  return only(x, 'op', 'control', 'value') && (x.op === 'fill' || x.op === 'select') &&
    typeof x.value === 'string' && x.value.length <= 512 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(x.value)
}
export function isBrowserCommand(x: unknown): x is BrowserCommand {
  if (!object(x) || !short(x.target, 104) || !target.test(x.target)) return false
  if (x.target.startsWith('link:')) return x.kind === 'act' && x.action === 'open' && only(x, 'kind', 'target', 'action')
  switch (x.kind) {
    case 'observe':
      return only(x, 'kind', 'target', 'picture', 'diagnostics', 'cursor') &&
        (x.picture === undefined || typeof x.picture === 'boolean') &&
        (x.diagnostics === undefined || typeof x.diagnostics === 'boolean') &&
        (x.cursor === undefined || validId(x.cursor))
    case 'act':
      if (!BROWSER_ACTIONS.some(action => action === x.action)) return false
      if (x.action === 'batch') return only(x, 'kind', 'target', 'action', 'observation', 'steps') &&
        validId(x.observation) && Array.isArray(x.steps) && x.steps.length > 0 && x.steps.length <= 8 &&
        x.steps.every(step) && new Set(x.steps.map(item => item.control)).size === x.steps.length
      if (x.action === 'click' || x.action === 'follow' || x.action === 'upload' || x.action === 'download') return only(x, 'kind', 'target', 'action', 'observation', 'control') &&
        validId(x.observation) && control(x.control)
      if (x.action === 'scroll') return only(x, 'kind', 'target', 'action', 'observation', 'delta') &&
        validId(x.observation) && typeof x.delta === 'number' && Number.isInteger(x.delta) && Math.abs(x.delta) <= 1200
      return x.action === 'reload' || x.action === 'back' || x.action === 'forward' ? only(x, 'kind', 'target', 'action', 'observation') && validId(x.observation)
        : only(x, 'kind', 'target', 'action') && (x.action === 'display' || x.action === 'reveal')
    case 'verify':
      return only(x, 'kind', 'target', 'observation', 'control', 'property', 'expected') &&
        validId(x.observation) && typeof x.control === 'number' && Number.isInteger(x.control) && x.control >= 1 && x.control <= 80 &&
        short(x.property, 48) && /^[a-z][a-zA-Z-]*$/.test(x.property) && short(x.expected, 160)
    default: return false
  }
}
export function isBrowserRequest(x: unknown): x is BrowserRequest {
  if (!object(x) || !validId(x.bindingId) || !validId(x.requestId) || !validId(x.runId) ||
      !validId(x.sessionId) || !Number.isSafeInteger(x.deadline) || !object(x.operation)) return false
  const op = x.operation
  return op.type === 'prepare' ? only(op, 'type', 'command') && isBrowserCommand(op.command)
    : op.type === 'execute' && only(op, 'type', 'permit', 'pending', 'actionId') && validId(op.permit) && (op.actionId === undefined || validId(op.actionId)) &&
      (op.pending === undefined || object(op.pending) && validId(op.pending.action) && Number.isSafeInteger(op.pending.timestamp))
}
export function isBrowserReply(x: unknown): x is BrowserReply {
  if (!object(x)) return false
  if (x.state === 'blocked') return short(x.reason, 400)
  if (x.state === 'prepared') return validId(x.permit) && short(x.summary, 2048) && validId(x.scope) && (x.site === undefined || validId(x.site)) && (x.object === undefined || validId(x.object))
  return (x.state === 'done' || x.state === 'conflict' || x.state === 'pending') && short(x.data, 16384) &&
    (x.image === undefined || (short(x.image, 2 * 1024 * 1024) && /^[A-Za-z0-9+/]+=*$/.test(x.image)))
}
