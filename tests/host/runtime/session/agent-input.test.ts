/**
 * 键入式点名（/agent:<类型> <任务>，子会话座）的原文保真：模型转录里是改写后的回合指令，
 * 历史回读只把用户原文显示成用户发言；元数据损坏按损坏拒绝。与 mcp-input 同一套自定义条目手法。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { findPiTranscriptFile, piSessionDir, readPiTranscript } from '../../../../src/host/kernel/transcript'
import { toChatMessages } from '../../../../src/host/runtime/message-projection'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cogent-agent-input-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

const RAW = '/agent:Reviewer 检查登录流程'
const REWRITTEN = '请用子智能体类型 `reviewer` 完成下面的任务：调用 subagent 工具，subagent_type 传 `reviewer`，prompt 传任务全文。\n\n任务：\n检查登录流程'

it('重新读取真实 pi 转录时只展示点名原文，不把改写后的回合指令显示成用户发言', () => {
  const id = 'agent-history'
  const session = PiSessionManager.create(root, piSessionDir(root, join(root, 'pi')), { id })
  const userEntryId = session.appendMessage({ role: 'user', content: REWRITTEN, timestamp: 1000 })
  session.appendCustomEntry('cogent.agent-input.v1', { version: 1, userEntryId, text: RAW, type: 'reviewer' })
  const path = findPiTranscriptFile(root, root, id)!
  const before = readFileSync(path, 'utf8')
  const history = readPiTranscript(root, root, id)!
  expect(history[0].agentInput).toEqual({ version: 1, userEntryId, text: RAW, type: 'reviewer' })
  expect(toChatMessages(history)[0].content).toBe(RAW)
  expect(before).toContain('请用子智能体类型')
  expect(readFileSync(path, 'utf8')).toBe(before)
})

it('元数据损坏（缺类型名）按损坏拒绝，不带着半份标注继续投影', () => {
  const id = 'agent-corrupt'
  const session = PiSessionManager.create(root, piSessionDir(root, join(root, 'pi')), { id })
  const userEntryId = session.appendMessage({ role: 'user', content: REWRITTEN, timestamp: 1000 })
  session.appendCustomEntry('cogent.agent-input.v1', { version: 1, userEntryId, text: RAW })
  expect(() => readPiTranscript(root, root, id)).toThrow('子智能体点名消息元数据损坏')
})
