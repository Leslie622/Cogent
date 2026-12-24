/**
 * 通用 Playwright 1.59.1 注入运行时（与工作区标签、BrowserTabRuntime 解耦，可直接复用于内置页、IM3 webview 或外部 CDP 目标）。
 * 资产由构建期插件 scripts/build/playwright-injected.ts 输出至 out/main/assets/pw-injected.js，运行时零依赖 playwright-core 包。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const PLAYWRIGHT_WORLD_NAME = 'cogent-playwright-locator'
const PLAYWRIGHT_GLOBAL = '__cogentPlaywright'
const HELPER_GLOBAL = '__cogentPlaywrightHelper'
const SECRET_GLOBAL = '__cogentPlaywrightSecrets'

export interface PlaywrightCdpSender {
  send<T = unknown>(method: string, params?: object, sessionId?: string): Promise<T>
}

export interface PlaywrightFrameContext {
  frameId: string
  sessionId?: string
  contextId: number
}

export interface SafeAriaSnapshot {
  yaml: string
  iframeRefs: string[]
  iframeDepths: Record<string, number>
  controls: Array<{
    nativeRef: string
    role: string
    name: string
    tag: string
    fieldType?: string
    disabled?: boolean
    readOnly?: boolean
    checked?: boolean
    hasValue?: boolean
    value?: string
    optionCount?: number
    options?: string[]
    box: { x: number; y: number; width: number; height: number }
  }>
}

export interface ActionableCheckResult {
  count: number
  actionable: boolean
  reason?: 'hidden' | 'disabled' | 'not-editable' | 'not-stable' | 'outside-viewport' | 'covered' | 'detached'
  obstruction?: string
  x?: number
  y?: number
  checked?: boolean
}

let cachedSource: string | undefined

export function loadBundledPlaywrightSource(): string {
  if (cachedSource !== undefined) return cachedSource
  const candidates = [
    join(import.meta.dirname, 'assets', 'pw-injected.js'),
    join(import.meta.dirname, '..', 'assets', 'pw-injected.js'),
    join(import.meta.dirname, '..', '..', 'assets', 'pw-injected.js'),
    join(process.cwd(), 'out', 'main', 'assets', 'pw-injected.js')
  ]
  for (const file of candidates) {
    if (existsSync(file)) {
      cachedSource = readFileSync(file, 'utf8')
      return cachedSource
    }
  }
  throw new Error('缺少浏览器定位内核资产 assets/pw-injected.js，请先运行 npm run build')
}

/** 统一选择器语法适配层（升级 Playwright 版本时仅改此处）。 */
export function toPlaywrightSelector(locator: string): string {
  const trimmed = locator.trim()
  if (!trimmed) throw new Error('选择器不能为空')
  if (/^(?:internal:|aria-ref=|css=|xpath=|text=|role=|label=)/i.test(trimmed)) {
    const colon = trimmed.indexOf('=')
    if (colon > 0) {
      const prefix = trimmed.slice(0, colon).toLowerCase()
      const value = trimmed.slice(colon + 1)
      switch (prefix) {
        case 'label': return `internal:label=${JSON.stringify(value)}`
        case 'testid': return `internal:testid=[data-testid=${JSON.stringify(value)}]`
        case 'role': return `internal:role=${value}`
        case 'text': return `internal:text=${JSON.stringify(value)}`
        case 'css': return `css=${value}`
        case 'aria-ref': return `aria-ref=${value}`
        case 'internal:role':
        case 'internal:label':
        case 'internal:text':
        case 'internal:testid': return trimmed
      }
    }
  }
  if (trimmed.startsWith('testid=')) {
    return `internal:testid=[data-testid=${JSON.stringify(trimmed.slice(7))}]`
  }
  return trimmed
}

/**
 * 隔离世界内脱敏 + 结构化快照 + 严格唯一可见选择器 + 可操作性检测辅助代码。
 * B0.5 实测确认 1.59.1 原始 incrementalAriaSnapshot 会输出 password/otp/-webkit-text-security/[data-cogent-private] 原值，
 * 故必须在隔离世界内逐节点按真实元素判定并剥离敏感值，禁止把原始 YAML 直接传出到 Main 或模型。
 */
const IN_WORLD_HELPERS = `
(() => {
  const SENSITIVE = 'input[type="password"],input[type="hidden"],input[autocomplete="one-time-code"],[data-cogent-private]';
  const secrets = globalThis.${SECRET_GLOBAL} || (globalThis.${SECRET_GLOBAL} = new WeakSet());
  const isMasked = (el) => {
    if (!(el instanceof Element)) return false;
    if (secrets.has(el) || el.matches(SENSITIVE)) return true;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable) {
      const sec = getComputedStyle(el).getPropertyValue('-webkit-text-security');
      return sec !== '' && sec !== 'none';
    }
    return false;
  };
  const isProtected = (el) => {
    for (let cur = el; cur; ) {
      if (isMasked(cur)) return true;
      const root = cur.getRootNode();
      cur = cur.assignedSlot || cur.parentElement || (root instanceof ShadowRoot ? root.host : null);
    }
    return false;
  };
  const clean = (s, n) => String(s ?? '').replace(/\\s+/gu, ' ').trim().slice(0, n);
  const queryStrictVisible = (injected, parsed, root) => {
    const matches = injected.querySelectorAll(parsed, root);
    if (!matches.length) return { element: null, count: 0 };
    if (matches.length === 1) return { element: matches[0], count: 1 };
    const vis = matches.filter(el => !!injected.elementState(el, 'visible').matches);
    if (vis.length === 1) return { element: vis[0], count: 1 };
    return { element: null, count: matches.length, ambiguous: true, visibleCount: vis.length };
  };
  const fieldTypeOf = (el) => {
    const tag = el.localName;
    if (tag === 'input') return el.type || 'text';
    if (tag === 'textarea') return 'textarea';
    if (tag === 'select') return 'select';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button' || el.getAttribute('role') === 'button') return 'button';
    if (el.isContentEditable) return 'editable';
    return undefined;
  };
  const captureSafeAriaSnapshot = (options = {}) => {
    const injected = globalThis.${PLAYWRIGHT_GLOBAL};
    const root = document.body || document.documentElement;
    if (!root) return { yaml: '', iframeRefs: [], iframeDepths: {}, controls: [] };
    const raw = injected.incrementalAriaSnapshot(root, { mode: 'ai' });
    const lines = String(raw.full || '').split('\\n');
    const safeLines = [];
    const controls = [];
    const maxControls = Math.min(options.maxControls || 200, 512);
    const refRe = /\\[ref=(e\\d+)\\]/;
    const roleLineRe = /^(\\s*-\\s+)([a-zA-Z0-9_-]+)(?:\\s+"((?:\\\\.|[^"\\\\])*)")?([^:]*?)(\\[ref=(e\\d+)\\])(.*)$/;
    let skipIndent = -1;
    for (const line of lines) {
      const indent = line.length - line.trimStart().length;
      if (skipIndent >= 0) {
        if (indent > skipIndent) continue;
        skipIndent = -1;
      }
      const refMatch = refRe.exec(line);
      if (!refMatch) {
        safeLines.push(line);
        continue;
      }
      const ref = refMatch[1];
      let el = null;
      try {
        el = injected.querySelectorAll(injected.parseSelector('aria-ref=' + ref), root)[0] || null;
      } catch { el = null; }
      if (el && el.matches && el.matches('input[type="hidden"]')) {
        skipIndent = indent;
        continue;
      }
      const privContainer = el && (el.matches?.('[data-cogent-private]') || (isProtected(el) && !['input', 'textarea', 'select'].includes(el.localName)));
      if (privContainer) {
        safeLines.push(line.slice(0, indent) + '- [private] [ref=' + ref + ']');
        skipIndent = indent;
        continue;
      }
      const protectedInput = el && isProtected(el);
      let outLine = line;
      if (protectedInput) {
        const colonIdx = line.indexOf(':', line.indexOf('[ref=' + ref + ']'));
        const hasVal = Boolean(el.value && el.value.length > 0);
        if (colonIdx >= 0) outLine = line.slice(0, colonIdx) + (hasVal ? ': [hasValue]' : '');
      }
      safeLines.push(outLine);
      if (el && controls.length < maxControls) {
        const parsedLine = roleLineRe.exec(line);
        const fType = fieldTypeOf(el);
        const rect = el.getBoundingClientRect();
        const isFormOrAction = Boolean(fType || ['checkbox', 'radio', 'combobox', 'option', 'switch', 'tab', 'menuitem', 'link', 'button', 'textbox', 'searchbox', 'spinbutton'].includes(parsedLine?.[2] || ''));
        if (isFormOrAction && rect.width > 0 && rect.height > 0) {
          const item = {
            nativeRef: ref,
            role: parsedLine?.[2] || el.getAttribute('role') || el.localName,
            name: clean(parsedLine?.[3] || el.getAttribute('aria-label') || '', 100),
            tag: el.localName,
            ...(fType && { fieldType: fType }),
            ...(el.disabled && { disabled: true }),
            ...(el.readOnly && { readOnly: true }),
            ...((fType === 'checkbox' || fType === 'radio') && { checked: Boolean(el.checked) }),
            box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
          };
          if (protectedInput) {
            if (el.value && el.value.length > 0) item.hasValue = true;
          } else if (fType && ['text', 'email', 'search', 'url', 'tel', 'number', 'date', 'textarea', 'editable'].includes(fType)) {
            const v = fType === 'editable' ? el.textContent : el.value;
            if (v) item.value = clean(v, 120);
          } else if (fType === 'select' && el instanceof HTMLSelectElement) {
            item.optionCount = el.options.length;
            item.options = Array.from(el.options).slice(0, 150).map(o => clean(o.label || o.text || o.value, 48));
            item.value = clean(el.selectedOptions[0]?.label || el.selectedOptions[0]?.text || el.value, 120);
          }
          controls.push(item);
        }
      }
    }
    return {
      yaml: safeLines.join('\\n'),
      iframeRefs: raw.iframeRefs || [],
      iframeDepths: raw.iframeDepths || {},
      controls
    };
  };
  const markSecretByRef = (ref) => {
    const injected = globalThis.${PLAYWRIGHT_GLOBAL};
    const root = document.body || document.documentElement;
    if (!root) return false;
    try {
      const el = injected.querySelectorAll(injected.parseSelector('aria-ref=' + ref), root)[0];
      if (!(el instanceof Element)) return false;
      secrets.add(el);
      return true;
    } catch { return false; }
  };
  const checkActionable = async (selector, opts = {}) => {
    const injected = globalThis.${PLAYWRIGHT_GLOBAL};
    const root = document.body || document.documentElement;
    if (!root) return { count: 0, actionable: false, reason: 'detached' };
    const parsed = injected.parseSelector(selector);
    const resolve = () => queryStrictVisible(injected, parsed, root);
    const first = resolve();
    if (!first.element) return { count: first.count, actionable: false, reason: first.ambiguous ? undefined : 'detached' };
    let el = first.element;
    if (typeof opts.expectedTag === 'string' && opts.expectedTag && el.localName !== opts.expectedTag) {
      return { count: 0, actionable: false, reason: 'detached' };
    }
    if (typeof opts.expectedName === 'string' && opts.expectedName) {
      const actual = clean(el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || el.textContent || '', 100);
      if (!actual || (!actual.includes(opts.expectedName) && !opts.expectedName.includes(actual))) {
        return { count: 0, actionable: false, reason: 'detached' };
      }
    }
    const states = ['visible'];
    if (opts.needsEnabled !== false) states.push('enabled');
    if (opts.needsEditable) states.push('editable');
    const checkStates = (candidate) => {
      if (!candidate.isConnected) return 'detached';
      for (const s of states) {
        const res = injected.elementState(candidate, s);
        if (res.received === 'error:notconnected') return 'detached';
        if (!res.matches) return s === 'visible' ? 'hidden' : s === 'enabled' ? 'disabled' : 'not-editable';
      }
      return null;
    };
    const bad0 = checkStates(el);
    if (bad0) return { count: 1, actionable: false, reason: bad0 };
    if (opts.reveal !== false) {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    }
    const raf = () => new Promise(r => {
      const v = el.ownerDocument?.defaultView;
      if (el.ownerDocument?.hidden || typeof v?.requestAnimationFrame !== 'function') {
        setTimeout(r, 16);
        return;
      }
      let settled = false;
      const done = () => { if (!settled) { settled = true; clearTimeout(timer); r(); } };
      const timer = setTimeout(done, 50);
      v.requestAnimationFrame(done);
    });
    let rect = el.getBoundingClientRect();
    if (opts.needsStable) {
      let stable = 0;
      for (let i = 0; i < 8 && stable < 2; i++) {
        await raf();
        const cur = el.isConnected ? el : resolve().element;
        if (!cur) return { count: 0, actionable: false, reason: 'detached' };
        const next = cur.getBoundingClientRect();
        const same = rect.left === next.left && rect.top === next.top && rect.width === next.width && rect.height === next.height;
        stable = same ? stable + 1 : 0;
        rect = next;
        el = cur;
      }
      if (stable < 2) return { count: 1, actionable: false, reason: 'not-stable' };
    }
    const bad1 = checkStates(el);
    if (bad1) return { count: 1, actionable: false, reason: bad1 };
    const checked = 'checked' in el ? Boolean(el.checked) : undefined;
    if (opts.needsHitTarget === false) return { count: 1, actionable: true, checked };
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const inVp = rect.width > 0 && rect.height > 0 && x >= 0 && y >= 0 && x <= globalThis.innerWidth && y <= globalThis.innerHeight;
    if (!inVp) return { count: 1, actionable: false, reason: 'outside-viewport', checked };
    const hit = injected.expectHitTarget({ x, y }, el);
    if (hit !== 'done') {
      return {
        count: 1, actionable: false, reason: 'covered', checked,
        obstruction: typeof hit === 'string' ? hit : (hit?.hitTargetDescription || 'another element')
      };
    }
    return { count: 1, actionable: true, x, y, checked };
  };
  globalThis.${HELPER_GLOBAL} = { captureSafeAriaSnapshot, queryStrictVisible, checkActionable, markSecretByRef };
  return true;
})()`

export async function ensurePlaywrightInjected(
  sender: PlaywrightCdpSender,
  frame: PlaywrightFrameContext,
  source: string = loadBundledPlaywrightSource()
): Promise<void> {
  const probe = await sender.send<{ result?: { value?: boolean } }>('Runtime.evaluate', {
    contextId: frame.contextId,
    expression: `Boolean(globalThis.${PLAYWRIGHT_GLOBAL} && globalThis.${HELPER_GLOBAL})`,
    returnByValue: true,
    silent: true,
    disableBreaks: true
  }, frame.sessionId)
  if (probe.result?.value === true) return
  const opts = {
    browserName: 'chromium',
    customEngines: [],
    isUnderTest: false,
    sdkLanguage: 'javascript',
    stableRafCount: 1,
    testIdAttributeName: 'data-testid'
  }
  const initExpr = `(() => {
    const module = {};
    ${source}
    globalThis.${PLAYWRIGHT_GLOBAL} = new (module.exports.InjectedScript())(globalThis, ${JSON.stringify(opts)});
    return (${IN_WORLD_HELPERS.trim()});
  })()`
  const result = await sender.send<{ result?: { value?: boolean }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.evaluate', {
    contextId: frame.contextId,
    expression: initExpr,
    returnByValue: true,
    silent: true,
    disableBreaks: true
  }, frame.sessionId)
  if (result.exceptionDetails || result.result?.value !== true) {
    const detail = result.exceptionDetails?.exception?.description ?? result.exceptionDetails?.text ?? ''
    throw new Error(`Playwright 隔离世界初始化失败${detail ? ': ' + detail.slice(0, 200) : ''}`)
  }
}

export async function captureSafeAriaSnapshot(
  sender: PlaywrightCdpSender,
  frame: PlaywrightFrameContext,
  maxControls = 200
): Promise<SafeAriaSnapshot> {
  const res = await sender.send<{ result?: { value?: SafeAriaSnapshot }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.evaluate', {
    contextId: frame.contextId,
    expression: `globalThis.${HELPER_GLOBAL}.captureSafeAriaSnapshot(${JSON.stringify({ maxControls })})`,
    returnByValue: true,
    silent: true,
    disableBreaks: true
  }, frame.sessionId)
  if (res.exceptionDetails || !res.result?.value) {
    const detail = res.exceptionDetails?.exception?.description ?? res.exceptionDetails?.text ?? ''
    throw new Error(`ARIA 快照读取失败${detail ? ': ' + detail.slice(0, 200) : ''}`)
  }
  return res.result.value
}

export async function checkPlaywrightActionable(
  sender: PlaywrightCdpSender,
  frame: PlaywrightFrameContext,
  locator: string,
  options: { reveal?: boolean; needsEnabled?: boolean; needsEditable?: boolean; needsStable?: boolean; needsHitTarget?: boolean; expectedTag?: string; expectedName?: string } = {}
): Promise<ActionableCheckResult> {
  const selector = toPlaywrightSelector(locator)
  const res = await sender.send<{ result?: { value?: ActionableCheckResult }; exceptionDetails?: unknown }>('Runtime.evaluate', {
    contextId: frame.contextId,
    expression: `globalThis.${HELPER_GLOBAL}.checkActionable(${JSON.stringify(selector)}, ${JSON.stringify(options)})`,
    returnByValue: true,
    awaitPromise: true,
    silent: true,
    disableBreaks: true
  }, frame.sessionId)
  if (res.exceptionDetails || !res.result?.value) {
    throw new Error('元素可操作性检查失败')
  }
  return res.result.value
}
