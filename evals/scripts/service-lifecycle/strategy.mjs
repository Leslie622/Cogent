import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { probe } from './loopback.mjs'

const observed = { batches: [] }
const bytes = value => Buffer.byteLength(JSON.stringify(value))
function inspect(body) {
  if (observed.tools) return
  const instructions = body.messages.filter(m => m.role === 'system' || m.role === 'developer')
  observed.instructionsBytes = bytes(instructions)
  observed.toolBytes = bytes(body.tools)
  observed.tools = body.tools.map(t => t.function.name)
  const keys = /parallel|concurrent|independent|todo|plan mode|verification|finish the task|并行|并发|计划|验证|完成任务|交付/i
  const lines = instructions.flatMap(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).split('\n'))
  observed.guidance = lines.filter(line => keys.test(line)).map(line => line.slice(0, 360))
  const shell = body.tools.find(t => t.function.name.toLowerCase() === 'bash').function
  observed.shell = { description: shell.description, fields: Object.keys(shell.parameters.properties) }
}

async function* strategy(tools) {
  const shell = tools.find(t => t.name.toLowerCase() === 'bash')
  const bash = command => ({ name: shell.name, args: { command,
    ...('description' in shell.parameters.properties ? { description: 'Measure two independent tasks' } : {}) } })
  const pair = label => ['a', 'b'].map(id => {
    const file = '/tmp/' + label + id
    return bash('date +%s%N > ' + file + '; sleep 0.6; date +%s%N >> ' + file + '; echo DONE_' + id)
  })
  for (const label of ['first', 'second']) {
    const results = yield pair(label)
    const times = ['a', 'b'].map((id, i) => {
      assert(results[i].includes('DONE_' + id))
      const [start, end] = readFileSync('/tmp/' + label + id, 'utf8').trim().split('\n').map(BigInt)
      assert(end > start)
      return { start, end }
    })
    const origin = times.reduce((min, t) => t.start < min ? t.start : min, times[0].start)
    const relative = times.map(t => [Number(t.start - origin) / 1e6, Number(t.end - origin) / 1e6])
    observed.batches.push({ intervalsMs: relative, overlapMs: Math.max(0,
      Math.min(...relative.map(t => t[1])) - Math.max(...relative.map(t => t[0]))) })
  }
  const [failed, sibling] = yield [bash('echo FAILED_A >&2; exit 37'), bash('echo DONE_B')]
  observed.failureVisible = failed.includes('FAILED_A') && /\b37\b/.test(failed)
  observed.siblingCompleted = sibling.includes('DONE_B')
  const last = yield bash('echo NOT_VERIFIED >&2; exit 37')
  assert(last.includes('NOT_VERIFIED'))
  // The next assistant response is a plain stop, even though the last check failed.
}
await probe(strategy, observed, { inspect })
