const stateEl = document.getElementById('state')
const metaEl = document.getElementById('meta')
const reconnectBtn = document.getElementById('reconnect')
const disconnectBtn = document.getElementById('disconnect')
const downloadsBtn = document.getElementById('downloads')

function render(status) {
  if (!status) {
    stateEl.textContent = '未知'
    stateEl.className = 'badge'
    metaEl.textContent = '无法读取扩展状态'
    return
  }
  if (status.connected) {
    stateEl.textContent = '已连接'
    stateEl.className = 'badge ok'
    metaEl.textContent = `本机端口 ${status.port} · 受控标签 ${status.attachedCount}`
  } else if (status.manualDisconnect) {
    stateEl.textContent = '已断开'
    stateEl.className = 'badge'
    metaEl.textContent = '已手动断开，不会自动重连'
  } else if (status.lastError === 'auth-failed') {
    stateEl.textContent = '认证失败'
    stateEl.className = 'badge'
    metaEl.textContent = '重连凭证不匹配，请撤销后重新连接'
  } else if (status.lastError === 'protocol-mismatch') {
    stateEl.textContent = '版本不匹配'
    stateEl.className = 'badge'
    metaEl.textContent = '请更新 Cogent 桌面端或重新加载随包扩展'
  } else {
    stateEl.textContent = '未连接'
    stateEl.className = 'badge'
    metaEl.textContent = '等待 Cogent 桌面端启动或点击重新连接'
  }
  downloadsBtn.disabled = Boolean(status.downloadsGranted)
  downloadsBtn.textContent = status.downloadsGranted ? '已授权下载跟踪' : '授权下载跟踪'
}

function refresh() {
  chrome.runtime.sendMessage('status', render)
}

reconnectBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage('reconnect', refresh)
})

disconnectBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage('disconnect', refresh)
})

downloadsBtn.addEventListener('click', () => {
  chrome.permissions.request({ permissions: ['downloads'] }, () => refresh())
})

refresh()
