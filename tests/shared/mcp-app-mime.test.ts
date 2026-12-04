/** 明确MIME与语法有效的参数才可交Chromium；未知二进制不借octet-stream进入资源协议。 */
import { expect, it } from 'vitest'
import { isAllowedMcpAppMimeType } from '../../src/protocol/mcp-apps'

it.each(['text/html;profile=mcp-app', 'text/css; charset=utf-8', 'Text/Plain; charset="utf-8"', 'application/wasm', 'image/png', 'application/json'])('允许已声明类型和合法参数：%s', value => {
  expect(isAllowedMcpAppMimeType(value)).toBe(true)
})
it.each(['application/octet-stream', 'application/x-msdownload', 'text/css; garbage', 'text/html; profile=mcp-app\r\nX-Test: injected', 'text/css; charset="unterminated', 'text/css; charset=utf-8; text/html', 'text/plain; x="bad\u0000"', 'text/plain; x=' + 'a'.repeat(513)])('拒绝未知二进制或畸形参数：%s', value => {
  expect(isAllowedMcpAppMimeType(value)).toBe(false)
})
