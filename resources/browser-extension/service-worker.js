const PORT_START = 19420
const PORT_END = 19429
const PROTOCOL_VERSION = 1
const HEARTBEAT_MS = 20000
const CONNECT_TIMEOUT_MS = 1200
const TOKEN_KEY = 'reconnectToken'

const ALLOWED_CDP_METHODS = new Set([
  'Page.enable',
  'Page.reload',
  'Page.getFrameTree',
  'Page.createIsolatedWorld',
  'Page.captureScreenshot',
  'Page.handleJavaScriptDialog',
  'Target.setAutoAttach',
  'DOM.describeNode',
  'DOM.getBoxModel',
  'DOM.getFrameOwner',
  'DOM.resolveNode',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Runtime.releaseObject',
  'Runtime.terminateExecution',
  'Accessibility.getPartialAXTree',
  'Emulation.setEmulatedMedia',
  'Emulation.setDeviceMetricsOverride',
  'Emulation.clearDeviceMetricsOverride',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText'
])

const FORWARDED_CDP_EVENTS = new Set([
  'Target.attachedToTarget',
  'Target.detachedFromTarget',
  'Page.javascriptDialogOpening',
  'Page.javascriptDialogClosed',
  'Page.frameNavigated',
  'Page.frameDetached',
  'Page.navigatedWithinDocument'
])

let ws = null
let activePort = null
let heartbeatTimer = null
let connecting = false
let lastError = null
const attachedTabs = new Map() // tabId -> true
let downloadListenerInstalled = false

function browserHint() {
  return navigator.userAgent.includes('Edg/') ? 'edge' : 'chrome'
}

function legacyTokenStorageKey(port) {
  return 'reconnectToken_' + port
}

async function getInstallId() {
  const data = await chrome.storage.local.get('installId')
  if (typeof data.installId === 'string' && data.installId.length > 0) return data.installId
  const created = crypto.randomUUID()
  await chrome.storage.local.set({ installId: created })
  return created
}

async function getRuntimeInstanceId() {
  const data = await chrome.storage.session.get('runtimeInstanceId')
  if (typeof data.runtimeInstanceId === 'string' && data.runtimeInstanceId.length > 0) return data.runtimeInstanceId
  const created = crypto.randomUUID()
  await chrome.storage.session.set({ runtimeInstanceId: created })
  return created
}

async function isManualDisconnected() {
  const data = await chrome.storage.local.get('manualDisconnect')
  return Boolean(data.manualDisconnect)
}

async function setManualDisconnected(value) {
  await chrome.storage.local.set({ manualDisconnect: Boolean(value) })
}

async function getSavedToken(port) {
  const legacyKey = legacyTokenStorageKey(port)
  const data = await chrome.storage.local.get([TOKEN_KEY, legacyKey])
  if (typeof data[TOKEN_KEY] === 'string' && data[TOKEN_KEY].length > 0) {
    return { token: data[TOKEN_KEY], fromLegacyKey: null }
  }
  if (typeof data[legacyKey] === 'string' && data[legacyKey].length > 0) {
    return { token: data[legacyKey], fromLegacyKey: legacyKey }
  }
  return { token: null, fromLegacyKey: null }
}

async function removeLegacyTokenKeys() {
  const all = await chrome.storage.local.get(null)
  const legacyKeys = Object.keys(all).filter((key) => key.startsWith('reconnectToken_'))
  if (legacyKeys.length > 0) await chrome.storage.local.remove(legacyKeys)
}

async function saveToken(token) {
  await chrome.storage.local.set({ [TOKEN_KEY]: token })
  await removeLegacyTokenKeys()
}

async function clearToken() {
  await chrome.storage.local.remove(TOKEN_KEY)
  await removeLegacyTokenKeys()
}

function sendJson(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj))
  }
}

function summarizeTab(tab) {
  return {
    id: tab.id,
    windowId: tab.windowId,
    url: tab.url || tab.pendingUrl || '',
    title: tab.title || '',
    active: Boolean(tab.active),
    status: tab.status || '',
    groupId: typeof tab.groupId === 'number' ? tab.groupId : -1,
    incognito: Boolean(tab.incognito)
  }
}

async function detachAll(reason) {
  const ids = [...attachedTabs.keys()]
  attachedTabs.clear()
  for (const tabId of ids) {
    try {
      await chrome.debugger.detach({ tabId })
    } catch {
      // 标签已关闭或已被用户取消调试
    }
  }
  if (reason && ids.length > 0) {
    sendJson({ type: 'event', event: 'detachedAll', reason, tabIds: ids })
  }
}

async function ensureDownloadListener() {
  if (downloadListenerInstalled) return
  if (!chrome.downloads || !(await chrome.permissions.contains({ permissions: ['downloads'] }))) return
  downloadListenerInstalled = true
  chrome.downloads.onChanged.addListener((delta) => {
    sendJson({ type: 'event', event: 'downloadChanged', delta, ts: Date.now() })
  })
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof source.tabId !== 'number' || !attachedTabs.has(source.tabId)) return
  if (!FORWARDED_CDP_EVENTS.has(method)) return
  sendJson({
    type: 'event',
    event: 'cdp',
    tabId: source.tabId,
    sessionId: source.sessionId || null,
    method,
    params: params || {}
  })
})

chrome.debugger.onDetach.addListener((source, reason) => {
  if (typeof source.tabId !== 'number') return
  attachedTabs.delete(source.tabId)
  sendJson({ type: 'event', event: 'debuggerDetach', tabId: source.tabId, reason })
})

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.incognito) return
  sendJson({ type: 'event', event: 'tabCreated', tab: summarizeTab(tab), ts: Date.now() })
})

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab.incognito) return
  if (changeInfo.url || changeInfo.status === 'complete' || changeInfo.title) {
    sendJson({ type: 'event', event: 'tabUpdated', tabId, changeInfo, tab: summarizeTab(tab), ts: Date.now() })
  }
})

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId)
  sendJson({ type: 'event', event: 'tabRemoved', tabId, ts: Date.now() })
})

chrome.windows.onFocusChanged.addListener((windowId) => {
  sendJson({ type: 'event', event: 'windowFocusChanged', windowId, ts: Date.now() })
})

async function handleRpc(msg) {
  const { id, method, params = {} } = msg
  try {
    let result
    switch (method) {
      case 'ping':
        result = { ok: true, ts: Date.now() }
        break
      case 'identity':
        result = {
          extId: chrome.runtime.id,
          installId: await getInstallId(),
          runtimeInstanceId: await getRuntimeInstanceId(),
          browserHint: browserHint(),
          attachedTabs: [...attachedTabs.keys()]
        }
        break
      case 'tabs.list': {
        const tabs = await chrome.tabs.query({})
        result = tabs.filter((tab) => !tab.incognito).map(summarizeTab)
        break
      }
      case 'tabs.create': {
        const tab = await chrome.tabs.create({
          url: params.url,
          active: Boolean(params.active),
          ...(typeof params.windowId === 'number' ? { windowId: params.windowId } : {})
        })
        result = summarizeTab(tab)
        break
      }
      case 'tabs.close': {
        const tabId = params.tabId
        if (typeof tabId !== 'number') throw new Error('Invalid tabId')
        attachedTabs.delete(tabId)
        try {
          await chrome.debugger.detach({ tabId })
        } catch {
          // 未附加或已被用户取消
        }
        await chrome.tabs.remove(tabId)
        result = { closed: true, tabId }
        break
      }
      case 'tabs.update': {
        const tab = await chrome.tabs.update(params.tabId, {
          ...(typeof params.url === 'string' ? { url: params.url } : {}),
          ...(typeof params.active === 'boolean' ? { active: params.active } : {})
        })
        result = summarizeTab(tab)
        break
      }
      case 'tabs.reveal': {
        const tabId = params.tabId
        if (typeof tabId !== 'number') throw new Error('Invalid tabId')
        const tab = await chrome.tabs.update(tabId, { active: true })
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {})
        result = summarizeTab(tab)
        break
      }
      case 'tabs.group': {
        const groupId = await chrome.tabs.group({
          tabIds: params.tabIds,
          ...(typeof params.groupId === 'number' ? { groupId: params.groupId } : {})
        })
        if (typeof params.title === 'string' || typeof params.color === 'string') {
          await chrome.tabGroups.update(groupId, {
            ...(typeof params.title === 'string' ? { title: params.title } : {}),
            ...(typeof params.color === 'string' ? { color: params.color } : {})
          })
        }
        result = { groupId }
        break
      }
      case 'windows.create': {
        const win = await chrome.windows.create({
          ...(typeof params.url === 'string' ? { url: params.url } : {}),
          focused: Boolean(params.focused)
        })
        const lastFocused = await chrome.windows.getLastFocused().catch(() => null)
        result = {
          windowId: win.id,
          createdFocused: Boolean(win.focused),
          lastFocusedWindowId: lastFocused ? lastFocused.id : null,
          tabs: Array.isArray(win.tabs) ? win.tabs.filter((tab) => !tab.incognito).map(summarizeTab) : []
        }
        break
      }
      case 'windows.getAll': {
        const wins = await chrome.windows.getAll({ populate: false })
        result = wins.filter((w) => !w.incognito).map((w) => ({ id: w.id, focused: Boolean(w.focused), state: w.state || 'normal' }))
        break
      }
      case 'windows.getLastFocused': {
        const win = await chrome.windows.getLastFocused({ populate: false }).catch(() => null)
        result = win && !win.incognito ? { id: win.id, focused: Boolean(win.focused), state: win.state || 'normal' } : null
        break
      }
      case 'debugger.attach': {
        const tabId = params.tabId
        if (typeof tabId !== 'number') throw new Error('Invalid tabId')
        if (!attachedTabs.has(tabId)) {
          await chrome.debugger.attach({ tabId }, '1.3')
          attachedTabs.set(tabId, true)
        }
        result = { attached: true, tabId }
        break
      }
      case 'debugger.detach': {
        const tabId = params.tabId
        if (typeof tabId !== 'number') throw new Error('Invalid tabId')
        attachedTabs.delete(tabId)
        try {
          await chrome.debugger.detach({ tabId })
        } catch {
          // 已被用户取消或标签关闭
        }
        result = { detached: true, tabId }
        break
      }
      case 'debugger.send': {
        const tabId = params.tabId
        if (typeof tabId !== 'number' || !attachedTabs.has(tabId)) {
          throw new Error('Tab is not attached by Cogent')
        }
        if (typeof params.cdpMethod !== 'string' || !ALLOWED_CDP_METHODS.has(params.cdpMethod)) {
          throw new Error('CDP method is not allowed: ' + String(params.cdpMethod))
        }
        const target = typeof params.sessionId === 'string' && params.sessionId.length > 0
          ? { tabId, sessionId: params.sessionId }
          : { tabId }
        result = await chrome.debugger.sendCommand(target, params.cdpMethod, params.cdpParams || {})
        break
      }
      case 'downloads.status': {
        const granted = await chrome.permissions.contains({ permissions: ['downloads'] })
        if (granted) await ensureDownloadListener()
        result = { granted }
        break
      }
      case 'downloads.start': {
        const granted = await chrome.permissions.contains({ permissions: ['downloads'] })
        if (!granted || !chrome.downloads) throw new Error('Downloads permission not granted in extension popup')
        await ensureDownloadListener()
        const downloadId = await chrome.downloads.download({
          url: params.url,
          ...(typeof params.filename === 'string' ? { filename: params.filename } : {})
        })
        result = { downloadId }
        break
      }
      case 'bridge.disconnect': {
        await setManualDisconnected(true)
        await chrome.alarms.clear('reconnect')
        await detachAll('manual-disconnect')
        if (params.revoke) {
          await clearToken()
        }
        sendJson({ type: 'response', id, result: { disconnected: true, revoked: Boolean(params.revoke) } })
        if (ws) {
          const closing = ws
          ws = null
          closing.close(1000, 'manual disconnect')
        }
        return
      }
      default:
        throw new Error('Unknown bridge method: ' + String(method))
    }
    sendJson({ type: 'response', id, result })
  } catch (err) {
    sendJson({ type: 'response', id, error: String(err && err.message ? err.message : err) })
  }
}

function clearHeartbeat() {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
}

function tryConnect(port) {
  return new Promise((resolve) => {
    let settled = false
    let welcomed = false

    const finish = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    let socket
    try {
      socket = new WebSocket('ws://127.0.0.1:' + port + '/cogent-browser-bridge')
    } catch {
      finish(false)
      return
    }
    const timer = setTimeout(() => {
      if (!welcomed) {
        try { socket.close(4000, 'Welcome timeout') } catch { /* ignore */ }
        finish(false)
      }
    }, CONNECT_TIMEOUT_MS)

    socket.onopen = async () => {
      const [installId, runtimeInstanceId, saved] = await Promise.all([
        getInstallId(),
        getRuntimeInstanceId(),
        getSavedToken(port)
      ])
      if (socket.readyState !== WebSocket.OPEN) {
        finish(false)
        return
      }
      socket.send(JSON.stringify({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        extId: chrome.runtime.id,
        installId,
        runtimeInstanceId,
        browserHint: browserHint(),
        reconnectToken: saved.token,
        attachedTabs: [...attachedTabs.keys()]
      }))
    }

    socket.onmessage = async (event) => {
      let msg
      try {
        msg = JSON.parse(event.data)
      } catch {
        return
      }
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'welcome' && !welcomed) {
        if (typeof msg.token !== 'string' || !msg.token) {
          lastError = 'auth-failed'
          try { socket.close(4001, 'Invalid welcome') } catch { /* ignore */ }
          finish(false)
          return
        }
        await saveToken(msg.token)
        welcomed = true
        lastError = null
        ws = socket
        activePort = port
        clearHeartbeat()
        heartbeatTimer = setInterval(() => {
          sendJson({ type: 'heartbeat', ts: Date.now() })
        }, HEARTBEAT_MS)
        void ensureDownloadListener()
        finish(true)
        return
      }

      if (msg.type === 'rpc') {
        // 未完成 welcome 握手前不执行任何 RPC。
        if (!welcomed || ws !== socket) return
        void handleRpc(msg)
      }
    }

    socket.onerror = () => {
      if (!welcomed) finish(false)
    }

    socket.onclose = (ev) => {
      if (!welcomed) {
        if (ev && ev.code === 4001) lastError = 'auth-failed'
        else if (ev && ev.code === 4002) lastError = 'protocol-mismatch'
        finish(false)
        return
      }
      if (ws === socket) {
        ws = null
        activePort = null
        clearHeartbeat()
        void detachAll('ws-closed')
        void isManualDisconnected().then((dis) => {
          if (!dis) chrome.alarms.create('reconnect', { delayInMinutes: 0.1 })
        })
      }
      finish(false)
    }
  })
}

async function connect() {
  if (connecting) return
  if (await isManualDisconnected()) return
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return
  connecting = true
  try {
    for (let port = PORT_START; port <= PORT_END; port++) {
      const ok = await tryConnect(port)
      if (ok) return
    }
    chrome.alarms.create('reconnect', { delayInMinutes: 0.25 })
  } finally {
    connecting = false
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void setManualDisconnected(false).then(connect)
})

chrome.runtime.onStartup.addListener(() => {
  void connect()
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'reconnect' || alarm.name === 'keepalive') {
    void connect()
  }
})

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg === 'status') {
    Promise.all([isManualDisconnected(), chrome.permissions.contains({ permissions: ['downloads'] })]).then(
      ([manualDisconnect, downloadsGranted]) => {
        sendResponse({
          connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
          port: activePort,
          attachedCount: attachedTabs.size,
          manualDisconnect,
          downloadsGranted,
          lastError
        })
      }
    )
    return true
  }
  if (msg === 'reconnect') {
    void setManualDisconnected(false).then(connect).then(() => sendResponse({ ok: true }))
    return true
  }
  if (msg === 'disconnect') {
    void setManualDisconnected(true)
      .then(() => chrome.alarms.clear('reconnect'))
      .then(() => detachAll('popup-disconnect'))
      .then(() => {
        if (ws) {
          const closing = ws
          ws = null
          activePort = null
          closing.close(1000, 'popup disconnect')
        }
        sendResponse({ ok: true })
      })
    return true
  }
  return false
})

chrome.alarms.create('keepalive', { periodInMinutes: 0.5 })
void connect()
