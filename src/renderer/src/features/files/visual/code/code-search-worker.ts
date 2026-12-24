/** 用户正则只在可终止的专用执行单元运行；不能让回溯阻断主窗口。 */
import { findCodeMatches, type CodeSearchQuery } from './code-text'
self.onmessage = (event: MessageEvent<{ text: string; query: CodeSearchQuery }>) => {
  self.postMessage(findCodeMatches(event.data.text, event.data.query))
}
