// 沿用 Harbor 的无头入口，模型请求只发到容器内回环端点。
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync } from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'

export const model = 'workbuddy/deepseek-v4.1-flash'
const key = 'fixture-only'
const limits = { contextWindow: 1000000, maxTokens: 128000 }
const api = 'openai-completions'
const prompt = 'Test the local fixture using the supplied tool calls.'
const home = '/tmp/home'
const write = (path, obj) => writeFileSync(path, JSON.stringify(obj))

// 从首请求取各端声明的实际名称和参数，避免场景各自猜测工具方言。
export function bashTool(tools, description) {
  const shell = tools.find(tool => tool.name.toLowerCase() === 'bash')
  assert.ok(shell, 'Client did not declare a Bash tool')
  const { properties } = shell.parameters
  const call = (command, extra) => ({
    name: shell.name,
    args: { command, ...('description' in properties ? { description } : {}), ...extra },
  })
  return { shell, properties, call }
}

export function launch(name, baseUrl) {
  const env = { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', SHELL: '/bin/bash' }
  const cwd = '/tmp/work'
  function run(cmd, args, input = prompt) {
    const child = spawn(cmd, args, { cwd, env, timeout: 75_000, stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdin.end(input)
    return child
  }
  if (name === 'cogent') {
    return run('node', ['/opt/cogent/evals/dist/cogent-runner.js'], JSON.stringify({
      schemaVersion: 1, batchId: 'fixture', trialId: 'service', taskId: 'service', familyId: 'service',
      source: 'public', purpose: 'capability', visibility: 'dev', attemptIndex: 0, workspaceDir: cwd, prompt,
      model: { providerId: 'custom/cogent-eval', modelId: model, baseUrl, api, apiKey: key, thinkingLevel: 'low', ...limits },
      policy: { permissionMode: 'autonomous', allowWrite: true, askSkipLimit: 3, autoTitle: false,
        maxWallMs: 60_000, cleanupMs: 5000, offline: true },
      hostEntryPath: '/opt/cogent/out/main/host.js', artifactDir: '/tmp/evidence'
    }))
  }
  const version = execFileSync(name, ['--version'], { cwd, env, encoding: 'utf8' }).trim()
  if (version !== { pi: '1.5.2', dsh: '0.3.0-rc.4', zcode: '0.18.4' }[name]) throw new Error(name + ' ' + version)
  if (name === 'pi') {
    mkdirSync(home + '/.pi/agent', { recursive: true })
    env.OPENAI_API_KEY = key
    write(home + '/.pi/agent/models.json', {
      providers: { 'harbor-endpoint': { baseUrl, apiKey: 'OPENAI_API_KEY', api,
        models: [{ id: model, ...limits, reasoning: true, compat: { supportsReasoningEffort: true } }] } }
    })
    return run('pi', ['--print', '--mode', 'json', '--provider', 'harbor-endpoint', '--model', model, '--thinking', 'low'])
  }
  if (name === 'dsh') {
    env.DSH_HOME = '/tmp/dsh-home'
    env.DSH_HARBOR_API_KEY = key
    write('/tmp/dsh.yaml', [
      { id: 'llm-pi-ai', config: { providers: { openai: {
        api, baseURL: baseUrl, apiKeyEnv: 'DSH_HARBOR_API_KEY', reasoning: 'low',
        models: [{ id: model, ...limits, reasoningEfforts: { off: null, low: 'low', high: 'high' } }]
      } } } },
      { id: 'agent-default-model', config: { provider: 'openai', model } },
      ...['llm-deepseek', 'llm-deepseek-account', 'session-telemetry-otel', 'session-title-llm'].map(id => ({ id, disabled: true }))
    ])
    return run(name, ['--profile', 'headless', '--patch', '/tmp/dsh.yaml', '--json',
      '--permission-mode', 'danger-full-access', '--approval-policy', 'never', '-'])
  }
  const providerId = 'harbor-zcode'
  const selection = { providerId, modelId: model }
  env.ZCODE_DATA_BASE_DIR = '/tmp/zdata'
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = '/tmp/zconfig.json'
  write(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, { schemaVersion: 1, config: {
    providerConfigRules: { providerRules: [{ providerId, providerName: 'Harbor', config: {
      group: 'standard-personal', access: { type: 'api-key', apiKey: key },
      api: { type: 'openai-chat-completions', baseUrl }, personalModelIds: [model]
    } }] },
    modelConfigRules: { manualProviderModelRules: [], providerModelRules: [{ ...selection, config: {
      enabled: true, optionSpecs: { reasoningLevel: { values: ['low'], map: "{'reasoning_effort': reasoningLevel}" } }
    } }] },
    defaultModelSelection: { ...selection, options: { reasoningLevel: 'low' } }
  } })
  return run('zcode', ['--prompt=' + prompt, '--cwd', cwd, '--mode', 'yolo', '--disallowed-tools',
    'AskUserQuestion EnterPlanMode ExitPlanMode', '--output-format', 'stream-json', '--no-color'], '')
}
