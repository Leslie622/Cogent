// Only the throwaway container's extracted dependency changes, one behavior per run.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { probe } from './loopback.mjs'

const observed = { cases: [] }
const [, , client, variant] = process.argv
const hash = data => createHash('sha256').update(data).digest('hex')
assert.equal(import.meta.dirname, '/opt/probe')
if (client === 'cogent') {
  const dir = '/opt/cogent/out/main/chunks/'
  const matches = readdirSync(dir).filter(f => f.endsWith('.js') && readFileSync(dir + f, 'utf8').includes('getLastLineBytes() {'))
  assert.equal(matches.length, 1)
  const path = dir + matches[0]
  observed.chunk = matches[0]
  const original = readFileSync(path, 'utf8')
  function replaceOnce(code, pattern, value) {
    assert.equal(code.split(pattern).length, 2, pattern)
    return code.replace(pattern, value)
  }
  let code = original
  if (variant === 'line-size' || variant === 'line-both') {
    code = replaceOnce(code, 'return this.currentLineBytes;', 'return this.hasOpenLine ? this.currentLineBytes : this.lastClosedBytes;')
    code = replaceOnce(code, 'this.completedLines += newlines;', String.raw`const previous = lastNewline > 0 ? text.lastIndexOf("\n", lastNewline - 1) : -1;
            this.lastClosedBytes = (previous === -1 ? this.currentLineBytes : 0)
                + byteLength(text.slice(previous + 1, lastNewline));
            this.completedLines += newlines;`)
  }
  if (variant === 'line-tail' || variant === 'line-both') {
    code = replaceOnce(code, 'return firstNewline === -1 ? this.tailText :', 'return firstNewline === -1 || firstNewline === this.tailText.length - 1 ? this.tailText :')
  }
  if (variant !== 'long-line') {
    assert.notEqual(original, code, 'Candidate no longer applies')
    writeFileSync(path, code)
  }
  observed.before = hash(original)
  observed.after = hash(code)
}
async function* scenario(tools) {
  const shell = tools.find(t => t.name.toLowerCase() === 'bash')
  const bash = command => ({ name: shell.name, args: { command,
    ...('description' in shell.parameters.properties ? { description: 'Inspect terminal line' } : {}) } })
  for (const [label, unit, count, ending, fail] of [
    ['short', 'x', 16, '\n', false],
    ['line', 'x', 61440, '\n', false],
    ['open', 'x', 61440, '', false],
    ['unicode', '界', 32768, '\n', true],
    ['rolling', 'x', 307200, '\n', false],
    ['rolling-open', 'x', 307200, '', false],
    ['next-line', 'x', 307200, '\nFINAL\n', false]
  ]) {
    const line = unit.repeat(count - 3 / Buffer.byteLength(unit)) + 'END'
    const input = 'prefix\n' + line + ending
    writeFileSync('/tmp/source', input)
    const result = yield bash('cat /tmp/source' + (fail ? '; exit 37' : ''))
    const files = [...result.matchAll(/\/tmp\/[\w./-]+\.(?:log|txt)\b/g)]
    const snapshot = result.split('\n\n[Showing')[0]
    const info = { label, lineBytes: Buffer.byteLength(line), shown: result.match(/\(line is ([^)]+)\)/)?.[1] ?? null,
      tail: result.includes('END'), final: result.includes('FINAL'), bodyBytes: Buffer.byteLength(snapshot),
      bodySha256: hash(snapshot), status37: /exit(?:ed with)? code:? 37/i.test(result),
      fullLog: files.some(([path]) => readFileSync(path, 'utf8') === input) }
    observed.cases.push(info)
    if (client === 'cogent' || client === 'pi') {
      assert(!fail || info.status37)
      assert(label === 'short' ? result === input : info.fullLog)
      if (label === 'next-line') assert(info.final)
      if (['line-tail', 'line-both'].includes(variant) && label === 'rolling') assert(info.tail)
      if (variant === 'line-both' && label === 'rolling') assert.equal(info.shown, '300.0KB')
      if (['line-size', 'line-both'].includes(variant) && ['line', 'open', 'unicode'].includes(label)) {
        assert.equal(info.shown, label === 'unicode' ? '96.0KB' : '60.0KB')
      }
    }
  }
}
await probe(scenario, observed)
