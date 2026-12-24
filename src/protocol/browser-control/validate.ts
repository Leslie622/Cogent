/** 两端对工具输入、混合批次步骤和桌面往返共用同一白名单。 */
import {
  BROWSER_ACTIONS, BROWSER_COLOR_SCHEMES, BROWSER_DIALOG_DECISIONS, BROWSER_MODIFIERS,
  BROWSER_MOUSE_BUTTONS, BROWSER_RETURN_OBSERVATIONS, BROWSER_VIEWPORT_ORIENTATIONS,
  BROWSER_VIEWPORT_PRESETS, BROWSER_WAIT_STATES,
  type BrowserCommand, type BrowserReply, type BrowserRequest, type BrowserStep
} from './contract'

const validId = (x: unknown): x is string => typeof x === 'string' && /^[\w-]{1,100}$/.test(x)
export const isBrowserPageTarget = (x: unknown): x is string => typeof x === 'string' && /^page:[a-f0-9]{12}$/.test(x)
const object = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x)
const only = (value: object, ...keys: string[]) => Object.keys(value).every(k => keys.includes(k))
const extraKeys = (value: object, ...keys: string[]) => Object.keys(value).filter(k => !keys.includes(k))
const short = (s: unknown, max: number): s is string => typeof s === 'string' && s.length > 0 && s.length <= max
const safeText = (s: unknown, max: number): s is string => typeof s === 'string' && s.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s)
export const browserTargetPattern = '^(new|visible|selected|ref:[1-9][0-9]{0,2}|page:[a-f0-9]{12}|link:[1-9][0-9]?|tab:[a-zA-Z0-9_-]{1,100})$'
const target = new RegExp(browserTargetPattern)
const control = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0 && x <= 120
const coord = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 10000
const point = (x: unknown) => object(x) && only(x, 'x', 'y') && coord(x.x) && coord(x.y)
const modifiers = (x: unknown) => x === undefined || (Array.isArray(x) && x.length <= 4 &&
  x.every(item => typeof item === 'string' && BROWSER_MODIFIERS.some(mod => mod === item)))
const scrollDelta = (x: unknown) => x === undefined || (typeof x === 'number' && Number.isInteger(x) && Math.abs(x) <= 2400)
const validPort = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= 65535
const validDevPath = (x: unknown): boolean => x === undefined || (typeof x === 'string' && x.length <= 2048 && (x === '' || (x.startsWith('/') && !x.startsWith('//') && !/\s/.test(x))))
const validUploadPaths = (x: unknown): boolean =>
  x === undefined || (Array.isArray(x) && x.length >= 1 && x.length <= 10 &&
    x.every(item => typeof item === 'string' && item.length >= 1 && item.length <= 1024 && !/[\u0000-\u001f]/.test(item) && /^(?:\/|[a-zA-Z]:[\\/]|\\\\)/.test(item)))
const hasControlOrPoint = (x: Record<string, unknown>) =>
  (control(x.control) && x.x === undefined && x.y === undefined) ||
  (x.control === undefined && coord(x.x) && coord(x.y))

const returnObs = (x: unknown) => x === undefined || BROWSER_RETURN_OBSERVATIONS.some(mode => mode === x)
function validateWaitFields(x: Record<string, unknown>): string | null {
  const validState = x.state === undefined || (typeof x.state === 'string' && BROWSER_WAIT_STATES.some(s => s === x.state))
  if (!validState) return `wait.state 仅支持：${BROWSER_WAIT_STATES.join(', ')}`
  const validControl = x.control === undefined || control(x.control)
  if (!validControl) return 'wait.control 必须是 1 到 120 的整数'
  const validRole = x.role === undefined || (short(x.role, 40) && /^[a-z][a-z0-9-]*$/i.test(x.role))
  const validName = x.name === undefined || short(x.name, 160)
  if (!validRole || !validName) return 'wait.role 或 wait.name 格式无效'
  if (x.text !== undefined && !short(x.text, 200)) return 'wait.text 须为 1-200 字符'
  if (x.urlIncludes !== undefined && !short(x.urlIncludes, 200)) return 'wait.urlIncludes 须为 1-200 字符'
  if (x.timeoutMs !== undefined && !(typeof x.timeoutMs === 'number' && Number.isInteger(x.timeoutMs) && x.timeoutMs >= 100 && x.timeoutMs <= 30000)) {
    return 'wait.timeoutMs 须为 100 到 30000 的整数'
  }
  const hasState = typeof x.state === 'string'
  if ((x.state === 'visible' || x.state === 'hidden') && x.control === undefined && x.role === undefined && x.name === undefined && x.text === undefined) {
    return `wait state=${x.state} 需要指定 control、role、name 或 text`
  }
  const hasCondition = x.text !== undefined || x.urlIncludes !== undefined || hasState || x.control !== undefined || x.role !== undefined || x.name !== undefined
  return hasCondition ? null : 'wait 至少需要 text、urlIncludes、state、control 或 role/name 之一'
}

export function explainBrowserStepError(x: unknown): string | null {
  if (!object(x) || typeof x.op !== 'string') return '批次步骤缺少有效的 op'
  switch (x.op) {
    case 'fill':
      return only(x, 'op', 'control', 'value', 'secret') && control(x.control) &&
        safeText(x.value, x.secret === true ? 4096 : 512) &&
        (x.secret === undefined || typeof x.secret === 'boolean')
        ? null : 'fill 步骤需要 control（1-120）与有效 value（普通最多 512 字符，安全凭据最多 4096 字符）'
    case 'select':
      return only(x, 'op', 'control', 'value') && control(x.control) && safeText(x.value, 512)
        ? null : 'select 步骤需要 control（1-120）与 value（最多 512 字符）'
    case 'check':
      return only(x, 'op', 'control', 'checked') && control(x.control) && typeof x.checked === 'boolean'
        ? null : 'check 步骤需要 control（1-120）与布尔值 checked'
    case 'click':
      return only(x, 'op', 'control', 'x', 'y', 'button', 'doubleClick', 'modifiers') &&
        hasControlOrPoint(x) &&
        (x.button === undefined || BROWSER_MOUSE_BUTTONS.some(b => b === x.button)) &&
        (x.doubleClick === undefined || typeof x.doubleClick === 'boolean') &&
        modifiers(x.modifiers)
        ? null : 'click 步骤需要 control 或 (x, y) 坐标'
    case 'hover':
      return only(x, 'op', 'control', 'x', 'y') && hasControlOrPoint(x)
        ? null : 'hover 步骤需要 control 或 (x, y) 坐标'
    case 'press':
      return only(x, 'op', 'key', 'control', 'modifiers') &&
        short(x.key, 32) && !/[\u0000-\u001f]/.test(x.key) &&
        (x.control === undefined || control(x.control)) && modifiers(x.modifiers)
        ? null : 'press 步骤需要 key（如 Enter、Tab、Escape）与可选 control/modifiers'
    case 'drag': {
      const hasStart = (control(x.fromControl) && x.from === undefined) || (x.fromControl === undefined && point(x.from))
      const hasEnd = (control(x.toControl) && x.to === undefined) || (x.toControl === undefined && point(x.to))
      const validSteps = x.steps === undefined || (typeof x.steps === 'number' && Number.isInteger(x.steps) && x.steps >= 1 && x.steps <= 30)
      return only(x, 'op', 'fromControl', 'toControl', 'from', 'to', 'steps', 'modifiers') &&
        hasStart && hasEnd && validSteps && modifiers(x.modifiers)
        ? null : 'drag 步骤需要起点（fromControl 或 from）与终点（toControl 或 to）'
    }
    case 'scroll': {
      const hasDelta = typeof x.delta === 'number' || typeof x.deltaX === 'number' || typeof x.deltaY === 'number'
      const hasAnchor = x.control === undefined || (x.x === undefined && x.y === undefined)
      const validAnchor = (x.control === undefined || control(x.control)) &&
        ((x.x === undefined && x.y === undefined) || (coord(x.x) && coord(x.y)))
      return only(x, 'op', 'delta', 'deltaX', 'deltaY', 'control', 'x', 'y') &&
        hasDelta && scrollDelta(x.delta) && scrollDelta(x.deltaX) && scrollDelta(x.deltaY) && hasAnchor && validAnchor
        ? null : 'scroll 步骤需要 delta/deltaX/deltaY（像素，绝对值 <= 2400）'
    }
    case 'wait':
      if (!only(x, 'op', 'text', 'urlIncludes', 'state', 'control', 'role', 'name', 'timeoutMs')) {
        return 'wait 步骤包含不支持的字段'
      }
      return validateWaitFields(x)
    default:
      return `不支持的批次步骤 op：${x.op}`
  }
}

export function isBrowserStep(x: unknown): x is BrowserStep {
  return explainBrowserStepError(x) === null
}

export function explainBrowserCommandError(x: unknown): string | null {
  if (!object(x) || !short(x.target, 104) || !target.test(x.target)) return '目标 target 无效，请使用 visible、selected、new、link:N、tab:编号、ref:N 或 page:编号'
  if (x.kind === 'observe') {
    return only(x, 'kind', 'target', 'picture', 'savePicture', 'diagnostics', 'aria', 'cursor', 'textOffset') &&
      (x.picture === undefined || typeof x.picture === 'boolean') &&
      (x.savePicture === undefined || typeof x.savePicture === 'boolean') &&
      (x.diagnostics === undefined || typeof x.diagnostics === 'boolean') &&
      (x.aria === undefined || typeof x.aria === 'boolean') &&
      (x.cursor === undefined || validId(x.cursor)) &&
      (x.textOffset === undefined || (typeof x.textOffset === 'number' && Number.isInteger(x.textOffset) && x.textOffset >= 0 && x.textOffset <= 1_000_000))
      ? null : '观察参数无效，支持 picture、savePicture、diagnostics、aria、cursor、textOffset'
  }
  if (x.kind === 'evaluate') {
    if (!only(x, 'kind', 'target', 'expression', 'awaitPromise', 'isolated', 'timeoutMs')) {
      return 'evaluate 包含不支持的字段'
    }
    if (typeof x.expression !== 'string' || x.expression.trim().length === 0 || new TextEncoder().encode(x.expression).length > 32 * 1024) {
      return 'evaluate 需要非空 expression 且 UTF-8 不超过 32 KiB'
    }
    if (x.awaitPromise !== undefined && typeof x.awaitPromise !== 'boolean') return 'evaluate.awaitPromise 须为布尔值'
    if (x.isolated !== undefined && typeof x.isolated !== 'boolean') return 'evaluate.isolated 须为布尔值'
    if (x.timeoutMs !== undefined && !(typeof x.timeoutMs === 'number' && Number.isInteger(x.timeoutMs) && x.timeoutMs >= 100 && x.timeoutMs <= 30000)) {
      return 'evaluate.timeoutMs 须为 100 到 30000 的整数'
    }
    return null
  }
  if (x.kind === 'verify') {
    if (!validId(x.observation)) return '缺少有效的观察编号 observation，请先调用 browser_observe'
    if (!control(x.control)) return '控件编号 control 必须是 1 到 120 的整数'
    if (!short(x.property, 48) || !/^[a-z][a-zA-Z-]*$/.test(x.property)) return '核对属性 property 无效'
    return short(x.expected, 160) ? null : '预期值 expected 须为 1 到 160 字符的字符串'
  }
  if (x.kind !== 'act') return '未知的浏览器工具类型'
  if (!BROWSER_ACTIONS.some(action => action === x.action))
    return `不支持的动作 action，可用：${BROWSER_ACTIONS.join(', ')}`
  if (!returnObs(x.returnObservation)) return 'returnObservation 仅支持 summary、full 或 none'
  if (x.target.startsWith('link:')) {
    if (x.action !== 'open') return 'link:N 目标仅支持 action: "open"'
    return only(x, 'kind', 'target', 'action', 'returnObservation') ? null : '使用 link:N 打开时不要传多余参数'
  }
  if (x.target === 'new' && x.action !== 'open') return 'target: "new" 仅支持 action: "open"'
  switch (x.action) {
    case 'open':
      if (!only(x, 'kind', 'target', 'action', 'url', 'devServerPort', 'browser', 'environment', 'profile', 'returnObservation')) {
        return 'open 包含不支持的字段'
      }
      if (x.browser !== undefined && x.browser !== 'builtin' && x.browser !== 'chrome' && x.browser !== 'edge') {
        return 'open.browser 仅支持 builtin、chrome 或 edge'
      }
      if (x.environment !== undefined && x.environment !== 'default' && x.environment !== 'isolated') {
        return 'open.environment 仅支持 default 或 isolated'
      }
      if (x.profile !== undefined && (typeof x.profile !== 'string' || x.profile.length === 0 || x.profile.length > 64)) {
        return 'open.profile 须为 1 到 64 字符的字符串'
      }
      if (x.environment === 'isolated' && (x.browser === undefined || x.browser === 'builtin')) {
        return 'open 指定 environment: "isolated" 时须同时指定 browser: "chrome" 或 "edge"'
      }
      if (x.profile !== undefined && x.browser === 'builtin') {
        return '内置浏览器不支持指定外部资料 profile'
      }
      if (x.devServerPort !== undefined) {
        return validPort(x.devServerPort) && validDevPath(x.url)
          ? null : 'open 指定 devServerPort（1-65535）时 url 须省略或为单个 / 开头的相对路径'
      }
      return x.target.startsWith('link:') ||
        (x.url === undefined && (x.browser === 'chrome' || x.browser === 'edge')) ||
        x.url === 'about:blank' ||
        short(x.url, 2048)
        ? null : 'open 需要 link:N 目标、devServerPort 或有效的 url 参数（打开外部 Chrome/Edge 可省略或传 about:blank）'
    case 'navigate':
      if (!only(x, 'kind', 'target', 'action', 'url', 'devServerPort', 'observation', 'returnObservation') ||
          (x.observation !== undefined && !validId(x.observation))) {
        return 'navigate 包含不支持的字段或无效 observation'
      }
      if (x.devServerPort !== undefined) {
        return validPort(x.devServerPort) && validDevPath(x.url)
          ? null : 'navigate 指定 devServerPort（1-65535）时 url 须省略或为单个 / 开头的相对路径'
      }
      return short(x.url, 2048) ? null : 'navigate 需要 devServerPort 或有效的 url 参数（1-2048 字符）'
    case 'display':
      return only(x, 'kind', 'target', 'action', 'returnObservation') ? null : 'display 只接受 returnObservation'
    case 'reveal':
      return only(x, 'kind', 'target', 'action') ? null : `${x.action} 不接受额外参数`
    case 'close': {
      const extras = extraKeys(x, 'kind', 'target', 'action')
      return extras.length === 0 ? null : `close 不支持字段：${extras.join(', ')}`
    }
    case 'batch':
      if (!validId(x.observation)) return '缺少有效的观察编号 observation，请先调用 browser_observe'
      if (!only(x, 'kind', 'target', 'action', 'observation', 'steps', 'returnObservation') ||
          !Array.isArray(x.steps) || x.steps.length === 0 || x.steps.length > 24) {
        return 'batch 需要 1 到 24 个有序步骤'
      }
      for (let i = 0; i < x.steps.length; i++) {
        const err = explainBrowserStepError(x.steps[i])
        if (err) return `第 ${i + 1} 步无效：${err}`
      }
      return null
    case 'fill':
      if (!validId(x.observation)) return '缺少有效的观察编号 observation，请先调用 browser_observe'
      return only(x, 'kind', 'target', 'action', 'observation', 'control', 'value', 'secret', 'returnObservation') && control(x.control) &&
        safeText(x.value, x.secret === true ? 4096 : 512) &&
        (x.secret === undefined || typeof x.secret === 'boolean')
        ? null : 'fill 需要 observation、control（1-120）与有效 value（普通最多 512 字符，安全凭据最多 4096 字符）'
    case 'select':
      if (!validId(x.observation)) return '缺少有效的观察编号 observation，请先调用 browser_observe'
      return only(x, 'kind', 'target', 'action', 'observation', 'control', 'value', 'returnObservation') && control(x.control) && safeText(x.value, 512)
        ? null : 'select 需要 observation、control（1-120）与 value（最多 512 字符）'
    case 'check':
      if (!validId(x.observation)) return '缺少有效的观察编号 observation，请先调用 browser_observe'
      return only(x, 'kind', 'target', 'action', 'observation', 'control', 'checked', 'returnObservation') && control(x.control) && typeof x.checked === 'boolean'
        ? null : 'check 需要 observation、control（1-120）与布尔值 checked'
    case 'click': {
      if (!validId(x.observation)) return '缺少有效的观察编号 observation，请先调用 browser_observe'
      const extras = extraKeys(x, 'kind', 'target', 'action', 'observation', 'control', 'x', 'y', 'button', 'doubleClick', 'modifiers', 'returnObservation')
      if (extras.length > 0) return `click 不支持字段：${extras.join(', ')}`
      return hasControlOrPoint(x) &&
        (x.button === undefined || BROWSER_MOUSE_BUTTONS.some(b => b === x.button)) &&
        (x.doubleClick === undefined || typeof x.doubleClick === 'boolean') &&
        modifiers(x.modifiers)
        ? null : 'click 需要 observation 以及 control 或 (x, y) 坐标'
    }
    case 'hover':
      if (!validId(x.observation)) return '缺少有效的观察编号 observation，请先调用 browser_observe'
      return only(x, 'kind', 'target', 'action', 'observation', 'control', 'x', 'y', 'returnObservation') && hasControlOrPoint(x)
        ? null : 'hover 需要 observation 以及 control 或 (x, y) 坐标'
    case 'drag': {
      if (!validId(x.observation)) return '缺少有效的观察编号 observation，请先调用 browser_observe'
      const hasStart = (control(x.fromControl) && x.from === undefined) || (x.fromControl === undefined && point(x.from))
      const hasEnd = (control(x.toControl) && x.to === undefined) || (x.toControl === undefined && point(x.to))
      const validSteps = x.steps === undefined || (typeof x.steps === 'number' && Number.isInteger(x.steps) && x.steps >= 1 && x.steps <= 30)
      return only(x, 'kind', 'target', 'action', 'observation', 'fromControl', 'toControl', 'from', 'to', 'steps', 'modifiers', 'returnObservation') &&
        hasStart && hasEnd && validSteps && modifiers(x.modifiers)
        ? null : 'drag 需要 observation、起点（fromControl 或 from）与终点（toControl 或 to）'
    }
    case 'press':
      return only(x, 'kind', 'target', 'action', 'observation', 'key', 'control', 'modifiers', 'returnObservation') &&
        short(x.key, 32) && !/[\u0000-\u001f]/.test(x.key) &&
        (x.observation === undefined || validId(x.observation)) &&
        (x.control === undefined || (control(x.control) && validId(x.observation))) &&
        modifiers(x.modifiers)
        ? null : 'press 需要 key（如 Enter、Tab、Escape）；若指定 control 则同时需要 observation'
    case 'upload':
      if (!validId(x.observation)) return '缺少有效的观察编号 observation，请先调用 browser_observe'
      return only(x, 'kind', 'target', 'action', 'observation', 'control', 'paths', 'returnObservation') &&
        control(x.control) && validUploadPaths(x.paths)
        ? null : 'upload 需要 observation、control（1-120）以及可选绝对路径数组 paths（1-10 项）'
    case 'follow':
    case 'download':
      if (!validId(x.observation)) return '缺少有效的观察编号 observation，请先调用 browser_observe'
      return only(x, 'kind', 'target', 'action', 'observation', 'control', 'returnObservation') && control(x.control)
        ? null : `${x.action} 需要 observation 与 control（1-120）`
    case 'scroll': {
      const hasDelta = typeof x.delta === 'number' || typeof x.deltaX === 'number' || typeof x.deltaY === 'number'
      const hasAnchor = x.control === undefined || (x.x === undefined && x.y === undefined)
      const validAnchor = (x.control === undefined || control(x.control)) &&
        ((x.x === undefined && x.y === undefined) || (coord(x.x) && coord(x.y)))
      const obsOk = x.control !== undefined ? validId(x.observation) : (x.observation === undefined || validId(x.observation))
      return only(x, 'kind', 'target', 'action', 'observation', 'delta', 'deltaX', 'deltaY', 'control', 'x', 'y', 'returnObservation') &&
        obsOk && hasDelta && scrollDelta(x.delta) && scrollDelta(x.deltaX) && scrollDelta(x.deltaY) && hasAnchor && validAnchor
        ? null : 'scroll 需要 delta/deltaX/deltaY（像素，绝对值 <= 2400）；指定 control 时需要 observation'
    }
    case 'reload':
    case 'back':
    case 'forward':
      return only(x, 'kind', 'target', 'action', 'observation', 'returnObservation') &&
        (x.observation === undefined || validId(x.observation))
        ? null : `${x.action} 只接受可选的 observation 和 returnObservation`
    case 'wait':
      if (!only(x, 'kind', 'target', 'action', 'observation', 'text', 'urlIncludes', 'state', 'control', 'role', 'name', 'timeoutMs', 'returnObservation')) {
        return 'wait 包含不支持的字段'
      }
      if (x.observation !== undefined && !validId(x.observation)) return 'observation 无效'
      if (x.control !== undefined && !validId(x.observation)) return 'wait 指定 control 时需要有效的 observation'
      return validateWaitFields(x)
    case 'dialog':
      if (!only(x, 'kind', 'target', 'action', 'decision', 'promptText', 'returnObservation')) {
        return 'dialog 不接受多余字段（如 observation），仅接受 decision、promptText、returnObservation'
      }
      return BROWSER_DIALOG_DECISIONS.some(d => d === x.decision) &&
        (x.promptText === undefined || safeText(x.promptText, 1000))
        ? null : 'dialog 需要 decision（accept 或 dismiss）'
    case 'resize': {
      const mode = x.mode ?? 'viewport'
      if (mode === 'fill') return only(x, 'kind', 'target', 'action', 'mode', 'returnObservation') ? null : 'resize fill 模式不接受宽高或预设参数'
      if (mode !== 'viewport') return 'resize mode 仅支持 fill 或 viewport'
      if (x.preset !== undefined) {
        const validPreset = typeof x.preset === 'string' && BROWSER_VIEWPORT_PRESETS.some(p => p === x.preset)
        const validOrientation = x.orientation === undefined || (typeof x.orientation === 'string' && BROWSER_VIEWPORT_ORIENTATIONS.some(o => o === x.orientation))
        return only(x, 'kind', 'target', 'action', 'mode', 'preset', 'orientation', 'returnObservation') && validPreset && validOrientation
          ? null : `resize preset 仅支持 ${BROWSER_VIEWPORT_PRESETS.join('/')}，orientation 仅支持 ${BROWSER_VIEWPORT_ORIENTATIONS.join('/')}，且不能与 width/height 混用`
      }
      if (x.orientation !== undefined) return 'resize orientation 仅能搭配 preset 使用'
      return only(x, 'kind', 'target', 'action', 'mode', 'width', 'height', 'returnObservation') &&
        typeof x.width === 'number' && Number.isInteger(x.width) && x.width >= 200 && x.width <= 3840 &&
        typeof x.height === 'number' && Number.isInteger(x.height) && x.height >= 200 && x.height <= 2160
        ? null : 'resize viewport 模式需要 preset 或整数 width（200-3840）和 height（200-2160）'
    }
    case 'colorScheme':
      return only(x, 'kind', 'target', 'action', 'scheme', 'returnObservation') &&
        BROWSER_COLOR_SCHEMES.some(s => s === x.scheme)
        ? null : 'colorScheme 需要 scheme（light、dark 或 system）'
    default:
      return `不支持的动作 action，可用：${BROWSER_ACTIONS.join(', ')}`
  }
}

export function isBrowserCommand(x: unknown): x is BrowserCommand {
  return explainBrowserCommandError(x) === null
}

export function isBrowserRequest(x: unknown): x is BrowserRequest {
  if (!object(x) || !validId(x.bindingId) || !validId(x.requestId) || !validId(x.runId) ||
      !validId(x.sessionId) || !Number.isSafeInteger(x.deadline) || !object(x.operation)) return false
  const op = x.operation
  return op.type === 'prepare' ? only(op, 'type', 'command') && isBrowserCommand(op.command)
    : op.type === 'execute' && only(op, 'type', 'permit') && validId(op.permit)
}

export function isBrowserReply(x: unknown, options?: { maxDataBytes?: number }): x is BrowserReply {
  if (!object(x)) return false
  if (x.state === 'blocked') return short(x.reason, 400)
  if (x.state === 'prepared') return validId(x.permit) && short(x.summary, 2048) && validId(x.scope)
  const maxDataBytes = options?.maxDataBytes ?? 32768
  return (x.state === 'done' || x.state === 'conflict' || x.state === 'pending') &&
    short(x.data, maxDataBytes) && new TextEncoder().encode(x.data).length <= maxDataBytes && validPageResult(x.data, maxDataBytes) &&
    (x.image === undefined || (short(x.image, 2 * 1024 * 1024) && /^[A-Za-z0-9+/]+=*$/.test(x.image)))
}

function validPageResult(data: string, maxDataBytes = 32768): boolean {
  let x: unknown
  try { x = JSON.parse(data) } catch { return true } // 兼容旧端的文字结果
  if (!object(x) || !['presentation', 'effects', 'dispatch', 'readback', 'sourcePage'].some(key => key in x)) return true
  if (new TextEncoder().encode(data).length > maxDataBytes ||
      x.page !== undefined && !isBrowserPageTarget(x.page) ||
      x.sourcePage !== undefined && !isBrowserPageTarget(x.sourcePage) ||
      x.dispatch !== undefined && !['unsent', 'sent', 'unknown'].includes(x.dispatch as string) ||
      x.readback !== undefined && !['ready', 'pending', 'unavailable', 'skipped'].includes(x.readback as string) ||
      x.readback === 'ready' && (!isBrowserPageTarget(x.page) || !validId(x.observation))) return false
  if (x.presentation !== undefined) {
    const p = x.presentation
    if (!object(p) || !['visible', 'background', 'unknown'].includes(p.state as string) ||
        p.visibleTarget !== undefined && !isBrowserPageTarget(p.visibleTarget) ||
        p.state === 'visible' && x.page !== undefined && p.visibleTarget !== x.page) return false
  }
  return x.effects === undefined || Array.isArray(x.effects) && x.effects.length <= 8 && x.effects.every(effect =>
    object(effect) && (effect.kind === 'popup' || effect.kind === 'tab' && ['foreground', 'background'].includes(effect.disposition as string) &&
      (effect.target === undefined || isBrowserPageTarget(effect.target) || typeof effect.target === 'string' && /^tab:[\w-]{1,100}$/.test(effect.target))))
}
