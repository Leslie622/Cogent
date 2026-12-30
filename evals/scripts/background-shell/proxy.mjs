// 批次私有的元数据代理。仅通过匿名管道传本次随机口令，等待全部请求与日志落定。
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const script = fileURLToPath(new URL('../magpie-metadata-proxy.py', import.meta.url))
const bundled = fileURLToPath(new URL('../../.venv-harbor/Scripts/python.exe', import.meta.url))
const wrapper = `
import importlib.util, json, sys
from pathlib import Path
cfg = json.loads(sys.stdin.readline())
spec = importlib.util.spec_from_file_location("mmp", cfg["script"])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
srv, _ = mod.start_proxy(upstream_url=cfg["upstream"], log_path=Path(cfg["log"]), listen_host=cfg["host"], trial_bearer=cfg["key"])
print("READY", srv.server_address[1], flush=True)
sys.stdin.readline()
pending = mod.stop_proxy(srv, drain_timeout=cfg["timeout"])
if pending:
    sys.exit(f"proxy drain timeout: {pending} outstanding request(s)")
print("DRAINED", flush=True)
`

export async function startDrainingProxy(log, { upstream = 'http://127.0.0.1:3425', host = '0.0.0.0', timeout = 10 } = {}) {
  const key = randomUUID()
  const child = spawn(existsSync(bundled) ? bundled : 'python', ['-B', '-X', 'utf8', '-c', wrapper], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  })
  let stderr = ''
  let drained = false
  child.stderr.setEncoding('utf8').on('data', c => { stderr += c })
  child.stdin.on('error', () => {}) // 进程异常退出由 close 统一判定，写端 EPIPE 不覆盖原始错误。
  const closed = new Promise(resolve => child.once('close', code => resolve(code)))
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('Proxy startup timeout')) }, 8000)
    child.once('error', reject)
    closed.then(() => { clearTimeout(timer); reject(new Error('Proxy startup failed: ' + stderr)) })
    createInterface({ input: child.stdout }).on('line', line => {
      if (line === 'DRAINED') drained = true
      if (/^READY \d+$/.test(line)) { clearTimeout(timer); resolve(Number(line.slice(6))) }
    })
    child.stdin.write(JSON.stringify({ script, upstream, log, host, key, timeout }) + '\n')
  })
  return {
    port, key,
    async stopAndDrain() {
      child.stdin.end('STOP\n')
      const code = await closed
      if (code !== 0 || !drained) throw new Error('Proxy did not drain cleanly: ' + stderr.trim())
    },
  }
}
