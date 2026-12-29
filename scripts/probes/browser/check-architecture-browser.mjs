/** 用真实 Chrome 验证离线架构地图；检查 21 个左侧视图、15 个源码调用图、下钻返回、连线契约、状态筛选、无裁切与单文件体积。 */
import assert from 'node:assert/strict'
import { mkdir, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(new URL('../../../docs/架构地图/package.json', import.meta.url))
const { chromium } = require('playwright')
const output = new URL('../../../tmp/架构地图验收/', import.meta.url)
const distUrl = new URL('../../../docs/架构地图/dist/index.html', import.meta.url)

const views = [
  { name: '架构总览', id: 'overview', nodes: 21, edges: 17 },
  { name: '桌面壳内部', id: 'desktopShell', nodes: 18, edges: 11 },
  { name: 'Host 服务层', id: 'services', nodes: 13, edges: 7 },
  { name: '执行能力', id: 'capabilities', nodes: 11, edges: 2 },
  { name: '数据与存储', id: 'storage', nodes: 20, edges: 15 },
  { name: '身份验证与权限', id: 'flowAuth', nodes: 12, edges: 12 },
  { name: '消息与审批闭环', id: 'flowApproval', nodes: 11, edges: 12 },
  { name: 'MCP 双轨机制', id: 'flowMcp', nodes: 12, edges: 9 },
  { name: '技能加载机制', id: 'flowSkills', nodes: 9, edges: 6 },
  { name: '钩子与扩展机制', id: 'flowHooks', nodes: 12, edges: 8 },
  { name: '上下文工程与压缩转录', id: 'flowCompaction', nodes: 15, edges: 12 },
  { name: '文件边界与产物交付', id: 'flowOutputs', nodes: 11, edges: 7 },
  { name: '凭据与模型出站', id: 'flowModels', nodes: 11, edges: 11 },
  { name: '提示词工程与装配', id: 'flowPrompts', nodes: 13, edges: 9 },
  { name: '子会话座', id: 'flowSubagents', nodes: 13, edges: 11 },
  { name: '工作区协同与浏览器操作', id: 'flowWorkspace', nodes: 15, edges: 14 },
  { name: '插件座与扩展分发', id: 'pluginSeat', nodes: 12, edges: 11 },
  { name: 'IM3 宿主插件平台', id: 'pluginPlatform', nodes: 13, edges: 9 },
  { name: 'Cogent 接入 IM3 架构', id: 'pluginIm3Bridge', nodes: 13, edges: 12 },
  { name: 'IM3 ⇄ Cogent 交互闭环', id: 'pluginIm3Interaction', nodes: 12, edges: 9 },
  { name: 'Cogent 评测蓝图', id: 'harnessBenchmark', nodes: 24, edges: 20 },
]

await mkdir(output, { recursive: true })
const distStat = await stat(distUrl)
assert.ok(distStat.size < 2 * 1024 * 1024, `离线单文件应小于 2MB，实际 ${(distStat.size / 1024 / 1024).toFixed(2)} MB`)

const browser = await chromium.launch({ channel: process.env.COGENT_BROWSER_CHANNEL ?? 'chrome', headless: true })
let devServer
try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, colorScheme: 'light', reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  const requests = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await page.route(/^https?:/, route => { requests.push(route.request().url()); return route.abort() })
  await page.goto(distUrl.href)
  await page.locator('.react-flow__node[data-id="host.api"]').waitFor()
  await page.evaluate(() => document.fonts.ready)

  const scale = async () => Number.parseInt(await page.getByLabel('当前缩放').innerText(), 10)
  const screenshot = name => page.screenshot({ path: fileURLToPath(new URL(name, output)), fullPage: true })
  const panel = page.getByRole('complementary', { name: '架构说明' })
  const nav = page.getByRole('navigation', { name: '架构导航' })

  async function noOverflow() {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight), false, '页面不应整体滚动或溢出')
    const clips = await page.locator('.architecture-node [data-slot="card"]').evaluateAll(cards =>
      cards.filter(card => card.scrollHeight > card.clientHeight + 1 || card.scrollWidth > card.clientWidth + 1).length,
    )
    assert.equal(clips, 0, '卡片内容不应裁切')
  }

  async function fitDiagram() {
    await page.getByRole('button', { name: '适应画布', exact: true }).click()
    await expectDiagramInView()
  }

  async function expectDiagramInView() {
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.architecture-canvas').getBoundingClientRect()
      return Array.from(document.querySelectorAll('.react-flow__node')).every(node => {
        const box = node.getBoundingClientRect()
        return box.left >= canvas.left + 20 && box.right <= canvas.right - 20
          && box.top >= canvas.top + 56 && box.bottom <= canvas.bottom - 72
      })
    })
  }

  async function reset() {
    await page.getByRole('button', { name: '复位画布', exact: true }).click()
    await page.waitForFunction(() => Number.parseInt(document.querySelector('[aria-label="当前缩放"]').textContent, 10) >= 85)
  }

  async function fold(side, closed) {
    const label = side === 'left' ? '左侧栏' : '右侧栏'
    await page.getByRole('button', { name: `${closed ? '折叠' : '展开'}${label}`, exact: true }).click()
    await page.waitForFunction(({ side, closed }) => {
      const width = document.querySelector(`.architecture-${side}`).getBoundingClientRect().width
      return closed ? width === 0 : width > 0
    }, { side, closed })
  }

  async function neutral(selector) {
    const colors = await page.locator(selector).evaluateAll(elements => elements.map(element => {
      const drawing = document.createElement('canvas').getContext('2d')
      drawing.fillStyle = getComputedStyle(element).backgroundColor
      drawing.fillRect(0, 0, 1, 1)
      return Array.from(drawing.getImageData(0, 0, 1, 1).data).slice(0, 3)
    }))
    for (const color of colors) assert.ok(Math.max(...color) - Math.min(...color) <= 1, `${selector} 应使用中性色：${color}`)
  }

  async function switchView(name) {
    await nav.getByRole('button', { name, exact: true }).click()
    await panel.getByRole('heading', { name, exact: true }).waitFor()
    await reset()
  }

  // 1. 验证三栏基础布局与左侧四分组导航（5 架构视图 + 12 专题流程 + 3 IM3 插件系统 + 1 评测蓝图 = 21 项）
  assert.equal(await nav.getByRole('button').count(), views.length)
  const left = await page.getByRole('complementary', { name: '架构目录' }).boundingBox()
  const center = await page.locator('.architecture-canvas').boundingBox()
  const right = await panel.boundingBox()
  assert.equal(left.x, 0)
  assert.equal(center.x, left.width)
  assert.equal(right.x, center.x + center.width)
  assert.equal(right.x + right.width, 1600)
  await neutral('.architecture-sidebar')

  // 2. 遍历全部 21 个左侧视图验证节点数、边数、无溢出、适应画布与小地图收放
  for (const current of views) {
    await switchView(current.name)
    assert.equal(await page.locator('.react-flow__node').count(), current.nodes, `${current.name} 节点数`)
    assert.equal(await page.locator('.react-flow__edge').count(), current.edges, `${current.name} 连线数`)
    assert.ok(await scale() >= 85, `${current.name} 默认缩放应保持可读`)
    await noOverflow()
    await fitDiagram()
    const clippedLabels = await page.locator('.architecture-relationship > g[transform]').evaluateAll(groups => groups.flatMap(group => {
      const text = group.querySelector('text').getBBox()
      const mask = group.querySelector('rect').getBBox()
      return text.x < mask.x - 1 || text.x + text.width > mask.x + mask.width + 1 || text.height > mask.height ? [group.textContent] : []
    }))
    assert.deepEqual(clippedLabels, [], `${current.name} 标签遮罩应容纳实际字体`)
    assert.equal(await page.locator('.react-flow__minimap').count(), 0, `${current.name} 全图可见时应收起小地图`)
    await screenshot(`视图-${current.id}.png`)
  }

  // 2b. 切换全部 15 张流程与插件视图的「源码版」并验证无裁切与布局异常
  for (const current of [
    { name: '身份验证与权限', id: 'flowAuthCode', nodes: 9, edges: 9 },
    { name: '消息与审批闭环', id: 'flowApprovalCode', nodes: 10, edges: 11 },
    { name: 'MCP 双轨机制', id: 'flowMcpCode', nodes: 9, edges: 8 },
    { name: '技能加载机制', id: 'flowSkillsCode', nodes: 7, edges: 6 },
    { name: '钩子与扩展机制', id: 'flowHooksCode', nodes: 11, edges: 10 },
    { name: '上下文工程与压缩转录', id: 'flowCompactionCode', nodes: 11, edges: 11 },
    { name: '文件边界与产物交付', id: 'flowOutputsCode', nodes: 9, edges: 8 },
    { name: '凭据与模型出站', id: 'flowModelsCode', nodes: 9, edges: 10 },
    { name: '提示词工程与装配', id: 'flowPromptsCode', nodes: 11, edges: 10 },
    { name: '子会话座', id: 'flowSubagentsCode', nodes: 10, edges: 11 },
    { name: '工作区协同与浏览器操作', id: 'flowWorkspaceCode', nodes: 13, edges: 16 },
    { name: '插件座与扩展分发', id: 'pluginSeatCode', nodes: 10, edges: 9 },
    { name: 'IM3 宿主插件平台', id: 'pluginPlatformCode', nodes: 12, edges: 11 },
    { name: 'Cogent 接入 IM3 架构', id: 'pluginIm3BridgeCode', nodes: 10, edges: 11 },
    { name: 'IM3 ⇄ Cogent 交互闭环', id: 'pluginIm3InteractionCode', nodes: 8, edges: 10 },
  ]) {
    await switchView(current.name)
    await page.getByRole('group', { name: '逻辑版与源码版切换', exact: true }).getByRole('button', { name: '源码版', exact: true }).click()
    await page.locator('.react-flow__node').first().waitFor()
    await reset()
    assert.equal(await page.locator('.react-flow__node').count(), current.nodes, `${current.id} 节点数`)
    assert.equal(await page.locator('.react-flow__edge').count(), current.edges, `${current.id} 连线数`)
    await noOverflow()
    await fitDiagram()
    await screenshot(`视图-${current.id}.png`)
    await page.getByRole('group', { name: '逻辑版与源码版切换', exact: true }).getByRole('button', { name: '逻辑版', exact: true }).click()
  }

  // 2c. 按任务高亮验收与复测，检查规划项和已实跑证据的边界。
  await switchView('Cogent 评测蓝图')
  const clients = page.locator('.react-flow__node[data-id="ev.scenario"] .architecture-stage')
  async function checkBenchmarkClients() {
    await clients.waitFor({ state: 'visible' })
    assert.equal(await clients.innerText(), 'Cogent · pi · DeepSeek Harness · ZCode')
    assert.ok(await clients.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight), '四端名单须完整显示')
    const names = await clients.boundingBox()
    const firstCard = await page.locator('.react-flow__node[data-id="ev.scenario.tools"]').boundingBox()
    assert.ok(names.y + names.height < firstCard.y, '四端名单不应遮挡首张场景卡')
  }
  await checkBenchmarkClients()
  const routeButton = page.getByRole('button', { name: '路线高亮', exact: true })
  const routeGroup = page.getByRole('group', { name: '路线高亮选择', exact: true })
  assert.equal(await routeButton.getAttribute('aria-pressed'), 'true')
  await routeButton.click()
  assert.equal(await routeGroup.count(), 0)
  await routeButton.click()
  await routeGroup.waitFor()
  await noOverflow()
  await fitDiagram()
  await screenshot('视图-harnessBenchmark-routes.png')
  const routeNode = id => page.locator(`.react-flow__node[data-id="ev.check.${id}"] .architecture-node`)
  for (const [id, label] of [
    ['tools', '工具执行'], ['context', '上下文管理'], ['terminal', '终端任务'], ['web', '网页操作'], ['office', '办公产物'],
  ]) {
    await routeGroup.getByRole('button', { name: label, exact: true }).click()
    assert.equal(await routeNode(id).getAttribute('data-route-focused'), 'true')
    assert.equal(await routeNode(id === 'tools' ? 'web' : 'tools').getAttribute('data-route-dimmed'), 'true')
  }
  await expectDiagramInView()
  await checkBenchmarkClients()
  await screenshot('视图-harnessBenchmark-route-focus.png')
  await routeNode('office').click()
  const officeScore = id => page.locator(`.react-flow__node[data-id="artifact.score.${id}"] .architecture-node`)
  const backToBenchmark = page.getByRole('button', { name: '返回Cogent 评测蓝图', exact: true })
  await panel.getByRole('heading', { name: '办公产物评测', exact: true }).waitFor()
  await expectDiagramInView()
  await noOverflow()
  assert.equal(await page.locator('.react-flow__node').count(), 15)
  assert.equal(await page.locator('.react-flow__edge').count(), 11)
  assert.equal(await page.locator('.architecture-node[data-status="planned"]').count(), 12)
  assert.ok(page.url().endsWith('#view=officeBenchmark'))
  await screenshot('视图-officeBenchmark.png')
  for (const id of ['pdf', 'pptx', 'xlsx', 'docx']) {
    await routeGroup.getByRole('button', { name: id.toUpperCase(), exact: true }).click()
    assert.equal(await officeScore(id).getAttribute('data-route-focused'), 'true')
    assert.equal(await officeScore(id === 'pdf' ? 'xlsx' : 'pdf').getAttribute('data-route-dimmed'), 'true')
  }
  await officeScore('docx').click()
  await panel.getByRole('heading', { name: '公文与报告评分', exact: true }).waitFor()
  await panel.getByText(/独立评阅/).waitFor()
  await page.waitForFunction(() => Number.parseInt(document.querySelector('[aria-label="当前缩放"]').textContent, 10) > 100)
  await screenshot('视图-officeBenchmark-detail.png')
  await panel.getByRole('tab', { name: '源码', exact: true }).click()
  await panel.getByText('办公产物评分依据', { exact: true }).waitFor()
  await screenshot('视图-officeBenchmark-sources.png')
  await routeGroup.getByRole('button', { name: 'XLSX', exact: true }).click()
  await panel.getByRole('heading', { name: '公式重算与回读', exact: true }).waitFor()
  await expectDiagramInView()
  await page.getByRole('button', { name: '切换深色', exact: true }).click()
  await screenshot('视图-officeBenchmark-xlsx-dark.png')
  await page.getByRole('button', { name: '切换浅色', exact: true }).click()
  await backToBenchmark.click()
  await routeNode('office').waitFor()
  assert.equal(await routeNode('office').getAttribute('data-route-focused'), 'true')
  await routeGroup.getByRole('button', { name: '全部路线', exact: true }).click()
  await panel.getByRole('heading', { name: 'Cogent 评测蓝图', exact: true }).waitFor()
  await expectDiagramInView()
  await panel.getByRole('tab', { name: '开源对照', exact: true }).click()
  await page.getByRole('button', { name: '切换深色', exact: true }).click()
  await fitDiagram()
  await screenshot('视图-harnessBenchmark-routes-dark.png')
  await page.getByRole('button', { name: '切换浅色', exact: true }).click()
  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 900 })
    await routeGroup.getByRole('button', { name: '办公产物', exact: true }).click()
    await fitDiagram()
    await noOverflow()
    const legend = await routeGroup.boundingBox()
    const toolbar = await page.locator('.canvas-top-controls').boundingBox()
    assert.ok(legend.y >= toolbar.y + toolbar.height, '路线须在工具栏下方')
    await screenshot(`视图-harnessBenchmark-${width}.png`)
    await routeNode('office').click()
    await backToBenchmark.waitFor()
    await officeScore('pdf').waitFor()
    await expectDiagramInView()
    await noOverflow()
    const officeLegend = await routeGroup.boundingBox()
    const officeToolbar = await page.locator('.canvas-top-controls').boundingBox()
    assert.ok(officeLegend.y >= officeToolbar.y + officeToolbar.height, '办公路线与返回工具栏不重叠')
    assert.ok(await routeGroup.locator('.route-legend-pills').evaluate(el => el.scrollWidth <= el.clientWidth), '四种格式应同时可见')
    await screenshot(`视图-officeBenchmark-${width}.png`)
    await backToBenchmark.click()
    await routeNode('office').waitFor()
    await routeGroup.getByRole('button', { name: '全部路线', exact: true }).click()
  }
  await page.setViewportSize({ width: 1600, height: 1000 })
  await fold('left', false)
  await fold('right', false)
  await page.getByRole('button', { name: '仅已实现', exact: true }).click()
  assert.equal(await routeNode('office').count(), 0)
  await checkBenchmarkClients()
  assert.equal(await routeGroup.count(), 0)
  await page.getByRole('button', { name: '全部', exact: true }).click()
  await routeGroup.getByRole('button', { name: '全部路线', exact: true }).waitFor()
  assert.equal(await routeNode('office').count(), 1)
  await routeNode('office').click()
  await backToBenchmark.waitFor()
  await page.reload()
  await backToBenchmark.click()
  await panel.getByRole('heading', { name: 'Cogent 评测蓝图', exact: true }).waitFor()

  // 3. 总览：阶段标题、KernelRunner、下钻桌面壳与返回、连线契约、状态筛选
  await switchView('架构总览')
  await fitDiagram()
  const hostStages = await page.locator('.react-flow__node[data-id="host"] .architecture-stage').evaluateAll(els => els.map(el => el.textContent))
  assert.deepEqual(hostStages, ['接入与协议', '业务分发', '内核执行', '模型出口'])

  // 筛选模式：仅已实现应隐藏规划节点与连线 / 高亮缺口
  const filterGroup = page.getByRole('group', { name: '完成度筛选', exact: true })
  await filterGroup.getByRole('button', { name: '仅已实现', exact: true }).click()
  assert.equal(await page.locator('.react-flow__node[data-id="host.adapter"]').count(), 0)
  assert.equal(await page.locator('.react-flow__node[data-id="host.native"] .architecture-node').getAttribute('data-dimmed'), 'false')
  await screenshot('视图-overview-implemented.png')
  await filterGroup.getByRole('button', { name: '高亮缺口', exact: true }).click()
  assert.equal(await page.locator('.react-flow__node[data-id="host.adapter"] .architecture-node').getAttribute('data-highlighted'), 'true')
  await filterGroup.getByRole('button', { name: '全部', exact: true }).click()

  // 点击主链连线（标签或路径）查看边界契约
  await page.locator('.react-flow__edge').filter({ hasText: 'IPC 转管道' }).locator('text').click()
  await panel.getByRole('heading', { name: '边界规则', exact: true }).waitFor()

  // 下钻「主 UI 桌面壳」→ 「桌面壳内部」，再一键返回并还原选中节点
  await page.getByRole('button', { name: '查看主 UI 桌面壳', exact: true }).click()
  await panel.getByRole('heading', { name: '桌面壳内部', exact: true }).waitFor()
  await page.getByRole('button', { name: '返回架构总览', exact: true }).click()
  await panel.getByRole('heading', { name: '主 UI 桌面壳', exact: true }).waitFor()

  // 点击节点 → 源码页签 → 验证复制路径按钮且无 GitHub 外链
  await fitDiagram()
  await page.getByRole('button', { name: '查看PiSdkKernel', exact: true }).click()
  await panel.getByRole('heading', { name: 'PiSdkKernel', exact: true }).waitFor()
  await panel.getByRole('tab', { name: '源码', exact: true }).click()
  assert.equal(await panel.locator('a[href*="github.com"]').count(), 0)
  const copySourceButton = panel.getByRole('button', { name: '复制路径 src/host/kernel/pi-session-factory.ts', exact: true })
  await copySourceButton.waitFor()

  // 4. 明暗持久化与侧栏独立折叠
  await fold('left', true)
  assert.equal((await page.locator('.architecture-canvas').boundingBox()).width, center.width + left.width)
  await fold('right', true)
  assert.equal((await page.locator('.architecture-canvas').boundingBox()).width, 1600)
  await fold('right', false)
  await fold('left', false)

  await page.getByRole('button', { name: '切换深色', exact: true }).click()
  await neutral('.architecture-sidebar')
  await switchView('Cogent 接入 IM3 架构')
  await fitDiagram()
  await screenshot('视图-pluginIm3Bridge-dark.png')
  await switchView('架构总览')
  await page.reload()
  await page.getByRole('button', { name: '切换浅色', exact: true }).waitFor()
  await page.getByRole('button', { name: '切换浅色', exact: true }).click()

  // 5. 响应式多视口（1920, 1440, 1024, 390）与窄屏 Esc 返回
  for (const width of [1920, 1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 1000 })
    await reset()
    await noOverflow()
    await fitDiagram()
    await noOverflow()
  }
  const mobileNode = page.getByRole('button', { name: '查看PiSdkKernel', exact: true })
  await mobileNode.click()
  await panel.getByRole('heading', { name: 'PiSdkKernel', exact: true }).waitFor()
  assert.equal((await page.locator('.architecture-canvas').boundingBox()).width, 390)
  await page.keyboard.press('Escape')
  assert.equal(await panel.count(), 0)

  // 6. 开发服务入口自检
  const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
  devServer = await createServer({
    root: fileURLToPath(new URL('../../../docs/架构地图/', import.meta.url)),
    configFile: fileURLToPath(new URL('../../../docs/架构地图/vite.config.ts', import.meta.url)),
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'warn',
  })
  await devServer.listen()
  const development = await context.newPage()
  development.on('pageerror', error => errors.push(error.message))
  development.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  development.on('response', response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`) })
  await development.goto(devServer.resolvedUrls.local[0])
  await development.locator('.react-flow__node[data-id="host.api"]').waitFor()
  assert.equal(await development.getByRole('navigation', { name: '架构导航' }).getByRole('button').count(), views.length)
  assert.deepEqual(errors, [])
  assert.deepEqual(requests, [], '离线 HTML 不应请求外部资源')

  console.log(JSON.stringify({
    passed: true,
    distSizeMB: Number((distStat.size / 1024 / 1024).toFixed(2)),
    views: views.length,
    widths: [1920, 1440, 1024, 390],
    errors,
    externalRequests: requests,
  }, null, 2))
} finally {
  if (devServer) await devServer.close()
  await browser.close()
}
