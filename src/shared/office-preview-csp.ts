/**
 * Office 查看器独立入口的唯一 CSP 策略：构建期写入 `<meta>`，Electron 文档协议同时写响应头。
 * 两处必须是同一串——Chromium 对 HTTP 头与 meta 取交集，任何一侧少一条指令都会在生产态收窄查看器能力。
 */
export function officePreviewCsp({ code, dev = false }: { code: string; dev?: boolean }): string {
  return `default-src 'none'; script-src ${code} 'wasm-unsafe-eval'${dev ? " 'unsafe-inline'" : ''}; style-src ${code} 'unsafe-inline'; img-src data: blob:; font-src ${code} data: blob:; media-src data: blob:; connect-src ${code} data: blob:${dev ? ' ws://localhost:* ws://127.0.0.1:*' : ''}; worker-src ${code} blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`
}
