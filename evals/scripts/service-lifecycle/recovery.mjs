import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { probe } from './loopback.mjs'

const observed = {}
async function* recovery(tools) {
  const shell = tools.find(t => t.name.toLowerCase() === 'bash')
  const bash = command => ({ name: shell.name, args: { command,
    ...('description' in shell.parameters.properties ? { description: 'Check error recovery' } : {}) } })
  const fail = yield bash('echo OUT_OK; echo STDERR_CAUSE >&2; exit 37')
  observed.short = { stdout: fail.includes('OUT_OK'), stderr: fail.includes('STDERR_CAUSE'), status: /\b37\b/.test(fail) }
  const missing = yield bash('missing_command_fixture_123')
  observed.missing = { command: missing.includes('missing_command_fixture_123'), status: /\b127\b/.test(missing) }
  const masked = yield bash('(exit 37) | cat; echo "PIPELINE_STATUS=$?"')
  observed.pipeline = masked.trim()
  const strict = yield bash('set -o pipefail; (exit 37) | cat; echo "PIPELINE_STATUS=$?"')
  observed.pipefailStatus = /\b37\b/.test(strict)
  const out = yield bash('node /opt/probe/fixture.mjs large | tee /tmp/original; exit 37')
  observed.long = { head: out.includes('OUTPUT_HEAD'), tail: out.includes('OUTPUT_TAIL'),
    status: /\b37\b/.test(out), bytes: readFileSync('/tmp/original').length, files: [] }
  for (const [path] of out.matchAll(/\/tmp\/[\w./-]+\.(?:log|txt)\b/g)) {
    const check = yield bash('node /opt/probe/fixture.mjs check ' + path)
    const read = yield bash('head -n 1 ' + path + '; tail -n 1 ' + path)
    observed.long.files.push({ path, identical: check.includes('IDENTICAL'),
      head: read.includes('OUTPUT_HEAD'), tail: read.includes('OUTPUT_TAIL') })
  }
  observed.lines = []
  for (const lf of [false, true]) {
    const text = yield bash("node -e 'process.stdout.write(\"prefix\\n\" + \"x\".repeat(61440)" +
      (lf ? ' + "\\n"' : '') + ")' | tee /tmp/test-line")
    const original = readFileSync('/tmp/test-line', 'utf8')
    assert.equal(original, 'prefix\n' + 'x'.repeat(61440) + (lf ? '\n' : ''))
    observed.lines.push({ lf, bytes: 61440, reported: text.match(/\(line is ([^)]+)\)/)?.[1] ?? null,
      longestRun: Math.max(...Array.from(text.matchAll(/x+/g), m => m[0].length)) })
  }
  const retry = yield bash('echo RECOVERED > /tmp/recovered; cat /tmp/recovered')
  observed.recovered = retry.includes('RECOVERED') && readFileSync('/tmp/recovered', 'utf8') === 'RECOVERED\n'
  assert(observed.short.stdout && observed.short.stderr && observed.recovered)
}
await probe(recovery, observed)
