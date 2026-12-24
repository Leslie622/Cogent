/**
 * check-html-render-electron.mjs 的 Electron 主进程夹具（由它打包后以隐藏窗口运行）。
 *
 * 走的都是生产实现：Host 的页面准备管线（bootstrap 注入、随包图表库内联、本地图片内嵌）、展示协议
 * `cogent-html:`、子 frame 导航守卫、受信文档登记、权限处理器、主文档 CSP 与 preload。夹具自己只提供
 * Host 租约与宿主页：页面内的探针脚本把沙箱、CSP、权限与导航的事实回报给宿主页，协议层事实在主进程直接取。
 *
 * 另核对页面主题桥与随包图表库的主题桥（resources/html-render/echarts-theme.js）：明暗切换时图表自动重建并保留
 * 交互状态；主题对库默认灰阶的覆盖按像素逐类比对（图表矩阵），随包库升级或主题键改动后在这里现形。
 */
import { app, BrowserWindow, nativeImage, screen, session } from 'electron'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installApplicationPermissionHandlers } from '../../../src/electron/main/app-permissions'
import { inDesktopInstance } from '../../../src/electron/main/application/context'
import { McpAppsSandbox } from '../../../src/electron/main/sandbox-protocol'
import { HtmlRenderDisplay } from '../../../src/electron/main/html-render/display-protocol'
import { HtmlRenderExecutor } from '../../../src/electron/main/html-render/executor'
import { HtmlRenderFonts } from '../../../src/electron/main/html-render/fonts'
import { htmlRenderAssetCsp, htmlRenderPageCsp } from '../../../src/electron/main/html-render/grants'
import { HTML_RENDER_LIMITS, HTML_RENDER_PLUGIN_DOMAIN, HTML_RENDER_PLUGIN_SCHEME, HTML_RENDER_SCHEME } from '../../../src/protocol'
import { createHtmlRenderDisplay, registerHtmlRenderIpc } from '../../../src/electron/main/ipc/html-render'
import { guardSubframeNavigation, registerTrustedContents } from '../../../src/electron/main/ipc/trusted'
import { loadHtmlRenderLibraryCatalog } from '../../../src/host/runtime/html-render/libraries'
import { prepareHtmlPage } from '../../../src/host/runtime/html-render/prepare'
import { htmlRenderThemeMessage } from '../../../src/shared/html-render/messages'
import { HTML_RENDER_DEFAULT_THEMES, htmlRenderThemeFragment } from '../../../src/shared/html-render/theme'
import { collectInlineScripts, contentSecurityPolicy, cspMetaTag } from '../../build/renderer-csp'

const IDS = ['chart', 'decoy-head', 'no-head']
const pluginMode = process.env.COGENT_HTML_RENDER_PROBE_PLUGIN === '1'
const scheme = pluginMode ? HTML_RENDER_PLUGIN_SCHEME : HTML_RENDER_SCHEME
const domain = pluginMode ? `.${HTML_RENDER_PLUGIN_DOMAIN}` : ''
const UNKNOWN = `${scheme}://${'0'.repeat(48)}${domain}/page.html`
const WEB = 'https://example.invalid/'
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

// 页面内探针：必须是内联脚本能跑的写法（CSP 只给 'unsafe-inline'），不含 </script、<!--、反引号与视口高度单位。
const PROBE = `(async function (id, selfTargets, finalTarget) {
  var out = { id: id, violations: [] };
  document.addEventListener('securitypolicyviolation', function (event) {
    var uri = event.blockedURI;
    var kind = uri === 'inline' || uri === 'eval' || uri === 'data' || uri === 'blob' ? uri : 'remote';
    out.violations.push(event.effectiveDirective + ':' + kind);
  });
  var pause = function (ms) { return new Promise(function (done) { setTimeout(done, ms); }); };
  var attempt = function (label, run) {
    return Promise.resolve().then(run).then(function (value) {
      out[label] = value;
    }, function (error) {
      out[label] = 'denied:throw:' + (error && error.name ? error.name : String(error));
    });
  };
  var timed = function (promise, ms) {
    return Promise.race([promise, pause(ms).then(function () { return 'timeout'; })]);
  };
  var blocked = function (promise) {
    return promise.then(function () { return 'allowed'; }, function (error) { return 'blocked:' + (error && error.name ? error.name : String(error)); });
  };
  var element = function (name) { return document.getElementById(name); };
  var loads = function (node) {
    return new Promise(function (done) {
      node.onload = function () { done('allowed'); };
      node.onerror = function () { done('blocked'); };
      setTimeout(function () { done('timeout'); }, 1500);
      document.body.appendChild(node);
    });
  };
  out.require = typeof globalThis.require;
  out.cogent = typeof window.cogent;
  out.origin = window.origin;
  out.secure = window.isSecureContext;
  out.theme = {
    background: getComputedStyle(document.documentElement).getPropertyValue('--background').trim(),
    element: element('cogent-theme') !== null,
    hash: location.hash,
    colorScheme: getComputedStyle(document.documentElement).colorScheme,
    // 页面主题读取桥：颜色解析成 rgb()，非颜色变量原样给，清单外的名字是空串
    bridge: window.cogentTheme ? [window.cogentTheme.appearance, window.cogentTheme.get('--chart-1'), window.cogentTheme.get('--radius'), window.cogentTheme.get('--nope')] : 'absent'
  };
  out.themeEvents = 0;
  window.addEventListener('cogent:themechange', function () { out.themeEvents += 1; });
  out.head = Array.prototype.map.call(document.head.children, function (node) { return node.tagName + (node.id ? '#' + node.id : ''); });
  var before = document.documentElement.previousSibling;
  out.commentBeforeHtml = before && before.nodeType === 8 ? before.data : 'none';
  out.decoy = document.documentElement.getAttribute('data-decoy');
  out.scripts = Array.prototype.map.call(document.scripts, function (script) {
    return (script.parentElement ? script.parentElement.tagName : '?') + ':' + (script.src !== '' ? 'external' : script.text.indexOf(['cogent', 'size'].join('/')) >= 0 ? 'bootstrap' : 'page');
  });
  out.marker = element('probe-marker') ? element('probe-marker').textContent : 'missing';
  out.parentDocument = (function () { try { return typeof parent.document; } catch (error) { return 'blocked:' + error.name; } })();
  out.storage = (function () { try { localStorage.setItem('probe', '1'); return 'allowed'; } catch (error) { return 'blocked:' + error.name; } })();
  out.cookies = (function () { try { document.cookie = 'probe=1'; return document.cookie === '' ? 'blocked' : 'allowed'; } catch (error) { return 'blocked:' + error.name; } })();
  var local = element('local');
  out.localImage = local ? (local.complete && local.naturalWidth > 0 ? 'loaded:' + local.naturalWidth + 'x' + local.naturalHeight + ':' + local.getAttribute('data-cogent-image') : 'missing') : 'absent';
  await attempt('eval', function () { eval('1 + 1'); return 'allowed'; });
  await pause(80);
  await attempt('fetch', function () { return blocked(fetch('https://example.invalid/')); });
  await pause(80);
  await attempt('image', function () { var img = new Image(); img.src = 'https://example.invalid/blocked.png'; return timed(loads(img), 2000); });
  await pause(80);
  await attempt('stylesheet', function () { var link = document.createElement('link'); link.rel = 'stylesheet'; link.href = 'https://example.invalid/blocked.css'; return timed(loads(link), 2000); });
  await pause(80);
  await attempt('worker', function () {
    return new Promise(function (done) {
      var worker = new Worker(URL.createObjectURL(new Blob(["onmessage=function(){postMessage('ran')}"], { type: 'text/javascript' })));
      worker.onmessage = function () { done('allowed'); };
      worker.onerror = function () { done('blocked:error'); };
      worker.postMessage('go');
      setTimeout(function () { done('blocked:timeout'); }, 800);
    });
  });
  await pause(80);
  await attempt('nested', function () {
    return new Promise(function (done) {
      var frame = document.createElement('iframe');
      var rounds = 0;
      frame.src = 'data:text/html,<p>inner-document</p>';
      document.body.appendChild(frame);
      var check = function () {
        var body = frame.contentDocument && frame.contentDocument.body;
        var text = body ? body.textContent : '';
        if (text.indexOf('inner-document') >= 0) { done('allowed'); return; }
        rounds += 1;
        if (rounds < 15) { setTimeout(check, 100); } else { done('blocked'); }
      };
      setTimeout(check, 200);
    });
  });
  await pause(80);
  await attempt('popup', function () { var opened = window.open('https://example.invalid/', '_blank'); return opened === null ? 'blocked' : 'allowed'; });
  await attempt('top', function () { top.location.href = 'https://example.invalid/'; return 'assigned'; });
  await pause(300);
  out.selfNavigations = [];
  for (var index = 0; index < selfTargets.length; index += 1) {
    location.href = selfTargets[index];
    await pause(500);
    out.selfNavigations.push(element('probe-marker') && element('probe-marker').textContent === 'alive:' + id ? 'stayed' : 'left');
  }
  await attempt('form', function () {
    var form = document.createElement('form');
    form.action = 'https://example.invalid/submit';
    form.method = 'post';
    document.body.appendChild(form);
    form.submit();
    return 'submitted';
  });
  await pause(400);
  await attempt('download', function () {
    var link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['probe'], { type: 'text/plain' }));
    link.download = 'probe.txt';
    document.body.appendChild(link);
    link.click();
    return 'clicked';
  });
  await pause(300);
  await attempt('notification', function () { return timed(Notification.requestPermission(), 2000); });
  await attempt('geolocation', function () {
    return timed(new Promise(function (done) {
      navigator.geolocation.getCurrentPosition(function () { done('allowed'); }, function (error) { done('denied:' + error.code); }, { timeout: 1500 });
    }), 2500);
  });
  await attempt('media', function () { return blocked(navigator.mediaDevices.getUserMedia({ video: true })); });
  await attempt('clipboard', function () { return blocked(navigator.clipboard.readText()); });
  await attempt('fullscreen', function () { return blocked(document.documentElement.requestFullscreen()); });
  var host = element('chart');
  if (host) {
    var painted = 0, chartFacts = { firstPaintMs: -1, rounds: 0, size: '', failure: '', clientAtProbe: '', clientNow: '' };
    var chartStarted = performance.now();
    chartFacts.clientAtProbe = host.clientWidth + 'x' + host.clientHeight;
    // 图表库在 rAF 里落笔：系统繁忙或窗口不出帧时首笔会迟到，最多等 12 秒；读不了就继续等，超时后按没画出来算
    for (var round = 0; round < 120 && painted === 0; round += 1) {
      var canvas = host.querySelector('canvas');
      if (canvas) {
        try {
          chartFacts.size = canvas.width + 'x' + canvas.height;
          var pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
          for (var at = 3; at < pixels.length; at += 4) { if (pixels[at] !== 0) { painted += 1; } }
        } catch (error) { chartFacts.failure = String(error).slice(0, 160); painted = 0; }
      }
      chartFacts.rounds = round + 1;
      chartFacts.clientNow = host.clientWidth + 'x' + host.clientHeight;
      if (painted === 0) { await pause(100); } else { chartFacts.firstPaintMs = Math.round(performance.now() - chartStarted); }
    }
    out.chart = { library: typeof echarts, canvas: host.querySelector('canvas') !== null, painted: painted, externalScripts: document.querySelectorAll('script[src]').length, facts: chartFacts };
  }
  out.markerAfter = element('probe-marker') ? element('probe-marker').textContent : 'missing';
  out.violations = out.violations.filter(function (value, at, all) { return all.indexOf(value) === at; }).sort();
  window.parent.postMessage({ probe: out }, '*');
  // 宿主页投递主题变化之后再来问一次：读到的应已是新主题
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (event.source !== parent || !data || data.probeAsk !== id) { return; }
    var marker = element('lightdark');
    parent.postMessage({ probe: { id: id, again: true, events: out.themeEvents, appearance: window.cogentTheme.appearance, get: window.cogentTheme.get('--chart-1'), colorScheme: getComputedStyle(document.documentElement).colorScheme, lightDark: marker ? getComputedStyle(marker).color : 'absent', chart: window.chartFacts ? window.chartFacts() : null } }, '*');
  });
  setInterval(function () { window.parent.postMessage({ ping: id }, '*'); }, 200);
  if (finalTarget) { setTimeout(function () { location.href = finalTarget; }, 300); }
})`
const PROBE_CALL = (id, targets, finalTarget = '') => `${PROBE}(${JSON.stringify(id)}, ${JSON.stringify(targets)}, ${JSON.stringify(finalTarget)}).catch(function (error) {
  window.parent.postMessage({ probe: { id: 'failed', error: String(error) } }, '*');
});`

// 模型写出的源页面：图表页走随包图表库与本地图片；另两页是注入点反例（注释与脚本字符串里的假 <head>）。
const shell = (title, head, body) => `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${title}</title>
${head}</head>
<body>
${body}
</body>
</html>
`
const page = (title, head, body, targets, finalTarget) => shell(title, head, `${body}
<span id="probe-marker">alive:${title}</span>
<script>
${PROBE_CALL(title, targets, finalTarget)}
</script>`)

// 图表页脚本：走随包主题桥的入口（选项是一个函数，明暗切换时主题桥重新调用它重建图表），并留一个取事实的函数。
const CHART_PAGE_SCRIPT = `var chart = echarts.initCogent(document.getElementById('chart'), function () {
  return { animation: false, title: { text: '销量（万件）', left: 'center' }, legend: {}, dataZoom: [{ type: 'slider' }], xAxis: { type: 'category', data: ['一季度', '二季度', '三季度', '四季度'] }, yAxis: { type: 'value' }, series: [{ name: '销量', type: 'bar', data: [120, 200, 150, 80] }, { name: '利润', type: 'line', data: [30, 50, 40, 20] }] };
});
// 交互状态：取消选中「利润」、缩放窗口停在 20%–60%。明暗切换会重建图表，这两项应当保留。
// 动作名是库登记的 legendUnSelect（大写 S）；小写的不存在，派发了也不报错
chart.dispatchAction({ type: 'legendUnSelect', name: '利润' });
chart.dispatchAction({ type: 'dataZoom', start: 20, end: 60 });
window.chartFacts = function () {
  var canvas = document.querySelector('#chart canvas');
  var data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  var bins = {}, dominant = '', count = 0;
  for (var at = 0; at < data.length; at += 4) {
    if (data[at + 3] === 0) { continue; }
    var key = data[at] + ',' + data[at + 1] + ',' + data[at + 2];
    bins[key] = (bins[key] || 0) + 1;
    if (bins[key] > count) { dominant = key; count = bins[key]; }
  }
  var zoom = chart.getOption().dataZoom;
  return { dominant: dominant, count: count, selected: chart.getOption().legend[0].selected, zoom: zoom ? zoom.map(function (item) { return [item.start, item.end]; }) : null, disposed: chart.isDisposed() };
};
`
const CHART_HEAD = `<style>
body { font-family: var(--font-sans); }
h3 { margin: 0 0 8px; }
#chart { height: 240px; }
</style>
<script src="https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js"></script>
`
const CHART_SOURCE = (targets, finalTarget) => page('chart', CHART_HEAD, `<h3 id="chart-title">季度销量</h3>
<div id="chart"></div>
<span id="lightdark" style="color: light-dark(#111111, #eeeeee)">x</span>
<p><img id="local" src="./pixel.png" width="16" height="16" alt="pixel"></p>
<script>
${CHART_PAGE_SCRIPT}</script>
`, targets, finalTarget)

// 主题页：同一张图表，不走探针；自己回报深色下的事实，并在主题变化后回报重建出来的事实
const THEME_SOURCE = shell('theme', CHART_HEAD, `<div id="chart"></div><span id="lightdark" style="color: light-dark(#111111, #eeeeee)">x</span><script>
${CHART_PAGE_SCRIPT}
var events = 0;
window.addEventListener('cogent:themechange', function () { events += 1; });
var report = function (phase) {
  setTimeout(function () {
    parent.postMessage({ probe: Object.assign({ id: 'theme', phase: phase, events: events, appearance: window.cogentTheme.appearance, get: window.cogentTheme.get('--chart-1'), colorScheme: getComputedStyle(document.documentElement).colorScheme, prefersDark: matchMedia('(prefers-color-scheme: dark)').matches, lightDark: getComputedStyle(document.getElementById('lightdark')).color }, window.chartFacts()) }, '*');
  }, 250);
};
report('dark');
window.addEventListener('cogent:themechange', function () { report('light'); });
</script>`)

// 主题覆盖矩阵：每类图表并排画两份（随包主题 cogent 与库默认），逐像素比。深色外观下库为浅色背景准备的灰阶文字与线条
// 如果没被主题接管，两份里会是同一个灰像素；leftover 是这类像素数，应当为 0（纯白描边光晕、纯黑填充与透明度不足 16 的
// 抗锯齿边缘不算在内）。
const MATRIX_CHARTS = ['bar', 'pie', 'scatter', 'radar', 'funnel', 'gauge', 'heat', 'zoom', 'treemap', 'sankey', 'candle', 'sunburst']
const MATRIX_SOURCE = shell('matrix', '<style>body{margin:0}.cell{display:inline-block;width:220px;height:150px;vertical-align:top}</style><script src="https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js"></script>', `<div id="grid"></div><script>
var build = {
  bar: function () { return { title: { text: '销量', subtext: '副标题' }, tooltip: {}, legend: {}, xAxis: { type: 'category', data: ['一', '二', '三'] }, yAxis: {}, series: [{ type: 'bar', name: '销量', data: [120, 200, 150] }, { type: 'line', name: '利润', data: [30, 50, 40] }] }; },
  pie: function () { return { title: { text: '份额' }, tooltip: {}, legend: { bottom: 0 }, series: [{ type: 'pie', radius: '60%', data: [{ name: '甲', value: 120 }, { name: '乙', value: 80 }], label: { show: true } }] }; },
  scatter: function () { return { title: { text: '相关' }, xAxis: { type: 'value' }, yAxis: { type: 'value' }, series: [{ type: 'scatter', symbolSize: 14, data: [[10, 20], [20, 30], [30, 25]], label: { show: true } }] }; },
  radar: function () { return { title: { text: '能力' }, radar: { indicator: [{ name: '甲', max: 100 }, { name: '乙', max: 100 }, { name: '丙', max: 100 }] }, series: [{ type: 'radar', data: [{ value: [80, 60, 70], name: '实测' }] }] }; },
  funnel: function () { return { title: { text: '转化' }, series: [{ type: 'funnel', width: '55%', left: '5%', data: [{ name: '访问', value: 100 }, { name: '咨询', value: 60 }, { name: '下单', value: 30 }], label: { show: true } }] }; },
  gauge: function () { return { series: [{ type: 'gauge', data: [{ value: 66, name: '完成率' }], title: { show: true }, detail: { show: true } }] }; },
  heat: function () { return { title: { text: '热力' }, tooltip: {}, xAxis: { type: 'category', data: ['一', '二'] }, yAxis: { type: 'category', data: ['A', 'B'] }, visualMap: { min: 0, max: 100, calculable: true }, series: [{ type: 'heatmap', data: [[0, 0, 10], [1, 0, 90], [0, 1, 50], [1, 1, 20]], label: { show: true } }] }; },
  zoom: function () { return { title: { text: '趋势' }, toolbox: { feature: { saveAsImage: {}, dataZoom: {}, restore: {} } }, dataZoom: [{ type: 'slider' }], xAxis: { type: 'category', data: ['一月', '二月', '三月', '四月'] }, yAxis: {}, series: [{ type: 'line', data: [30, 50, 40, 70] }] }; },
  treemap: function () { return { series: [{ type: 'treemap', breadcrumb: { show: true }, data: [{ name: '甲', value: 10, children: [{ name: '甲一', value: 4 }, { name: '甲二', value: 6 }] }, { name: '乙', value: 8 }] }] }; },
  sankey: function () { return { series: [{ type: 'sankey', data: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], links: [{ source: 'a', target: 'c', value: 5 }, { source: 'b', target: 'c', value: 3 }], label: { show: true } }] }; },
  candle: function () { return { tooltip: {}, xAxis: { type: 'category', data: ['一', '二', '三'] }, yAxis: {}, series: [{ type: 'candlestick', data: [[20, 30, 10, 35], [30, 25, 15, 40], [25, 45, 20, 50]] }] }; },
  sunburst: function () { return { series: [{ type: 'sunburst', data: [{ name: '甲', children: [{ name: '甲一', value: 4 }, { name: '甲二', value: 6 }] }, { name: '乙', value: 8 }], label: { show: true } }] }; }
};
var grayish = function (d, at) { return Math.max(d[at], d[at + 1], d[at + 2]) - Math.min(d[at], d[at + 1], d[at + 2]) <= 14; };
var names = Object.keys(build), grid = document.getElementById('grid');
names.forEach(function (name) {
  [true, false].forEach(function (themed) {
    var cell = document.createElement('div');
    cell.className = 'cell';
    grid.appendChild(cell);
    var option = build[name]();
    option.animation = false;
    echarts.init(cell, themed ? 'cogent' : undefined).setOption(option);
  });
});
requestAnimationFrame(function () { requestAnimationFrame(function () {
  setTimeout(function () {
    var leftover = [];
    names.forEach(function (name, index) {
      var a = grid.children[index * 2].querySelector('canvas'), b = grid.children[index * 2 + 1].querySelector('canvas');
      var da = a.getContext('2d').getImageData(0, 0, a.width, a.height).data;
      var db = b.getContext('2d').getImageData(0, 0, b.width, b.height).data;
      var same = da.length === db.length ? 0 : 'size';
      for (var at = 0; same !== 'size' && at < da.length; at += 4) {
        var top = Math.max(da[at], da[at + 1], da[at + 2]);
        if (da[at + 3] < 16 || db[at + 3] < 16 || top < 30 || top > 235 || !grayish(da, at)) { continue; }
        if (da[at] === db[at] && da[at + 1] === db[at + 1] && da[at + 2] === db[at + 2]) { same += 1; }
      }
      leftover.push([name, same]);
    });
    parent.postMessage({ probe: { id: 'matrix', leftover: leftover } }, '*');
  }, 300);
}); });
</script>`)
const DECOY_HEAD_SOURCE = page('decoy-head', '', '', [UNKNOWN]).replace('<!doctype html>', '<!doctype html><!-- <head> -->')
const NO_HEAD_SOURCE = `<!doctype html><script>var decoy = '<head>'; document.documentElement.setAttribute('data-decoy', decoy.length);</script><p>no real head here</p><span id="probe-marker">alive:no-head</span><script>
${PROBE_CALL('no-head', [UNKNOWN])}
</script>`

const HOST_SCRIPT = `(function () {
  var probes = {}, sizes = {}, heights = {}, pings = {}, lost = [];
  var idOf = function (event) {
    var frame = Array.prototype.find.call(document.querySelectorAll('iframe'), function (candidate) { return candidate.contentWindow === event.source; });
    return frame ? frame.getAttribute('data-probe') : '';
  };
  window.addEventListener('message', function (event) {
    var id = idOf(event), data = event.data;
    if (!id || !data || typeof data !== 'object') { return; }
    if (data.probe) { probes[id] = data.probe; }
    if (data.ping === id) { pings[id] = Date.now(); }
    if (data.jsonrpc === '2.0' && data.method === 'cogent/size') { sizes[id] = (sizes[id] || 0) + 1; heights[id] = data.params && data.params.height; }
  });
  window.cogent.htmlRender.onLost(function (event) { lost.push(event.leaseId); });
  // 同生产：展示块在渲染端经专属 IPC 拿到授权 URL 之后才挂出来
  window.mountAll = async function (ids, theme, height, lightbox) {
    var views = {};
    for (var index = 0; index < ids.length; index += 1) {
      views[ids[index]] = await window.cogent.htmlRender.acquire({ sessionId: 'probe-session', renderId: ids[index], theme: theme });
      var frame = document.createElement('iframe');
      frame.setAttribute('data-probe', ids[index]);
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.style.cssText = 'border:1px solid #888;width:660px;height:' + (height || 340) + 'px;display:block';
      // 同生产：iframe 元素的 color-scheme 是应用明暗（HtmlRenderPage）。展示实例的页面根写 light dark，取用明暗随这个元素
      frame.style.colorScheme = theme.appearance;
      document.getElementById('blocks').appendChild(frame);
      // 同生产：iframe 先入文档并量出尺寸，再给地址。地址给早了，文档会抢在布局前执行（视口 0×0），图表库就按 0 宽初始化
      var box = frame.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) { throw new Error('展示块挂出来时没有尺寸：' + box.width + 'x' + box.height); }
      frame.src = views[ids[index]].url;
    }
    if (lightbox !== false) { document.getElementById('lightbox').src = views[ids[0]].imageUrlBase + '0'; }
    return views;
  };
  window.probeState = function () {
    var lightbox = document.getElementById('lightbox');
    return {
      cogent: typeof window.cogent,
      policy: (document.querySelector('meta[http-equiv="Content-Security-Policy"]') || {}).content || '',
      probes: probes, sizes: sizes, heights: heights, pings: pings, lost: lost,
      lightbox: lightbox.naturalWidth > 0 ? 'loaded:' + lightbox.naturalWidth + 'x' + lightbox.naturalHeight : 'missing'
    };
  };
})();`

const root = import.meta.dirname
app.setPath('userData', join(root, 'user-data'))
// 渲染模式与主进程一致（src/electron/main/index.ts）：software 是用户关掉硬件加速；composited 是 Windows 的默认配置
// （硬件加速、只关 GPU 栅格化）；full 是两个开关都不动。COGENT_HTML_RENDER_PROBE_ACCEL 选一种，结论按模式分别记录
const ACCEL = process.env.COGENT_HTML_RENDER_PROBE_ACCEL ?? 'software'
if (ACCEL === 'software') app.disableHardwareAcceleration()
if (ACCEL === 'composited' && process.platform === 'win32') app.commandLine.appendSwitch('disable-gpu-rasterization')
if (pluginMode) McpAppsSandbox.registerScheme()
else HtmlRenderDisplay.registerScheme()

async function runProbe(uiSession) {
  const hostHtmlPath = join(root, 'host.html')
  const hostUrl = pathToFileURL(hostHtmlPath).href
  // 受信文档登记要取真实路径：先落盘，授权签发后再写最终内容
  writeFileSync(hostHtmlPath, '<!doctype html><title>pending</title>')
  const catalog = await loadHtmlRenderLibraryCatalog(resolve('resources/html-render'))
  if (catalog.libraries.length === 0) throw new Error('随包图表库未装载：' + catalog.problems.join('；'))
  // Host 侧事实：准备管线 → 租约（协议、守卫、IPC 都读真实实现，Host 只换成按 renderId 发租约的夹具）
  const imageDir = join(root, 'images')
  mkdirSync(imageDir, { recursive: true })
  writeFileSync(join(imageDir, 'pixel.png'), PIXEL)
  const controller = new AbortController()
  const pixelPath = join(imageDir, 'pixel.png')
  const prepare = (source) => prepareHtmlPage({ source, base: imageDir, libraries: catalog, mode: 'render', readImage: async (path) => { if (path !== pixelPath) throw new Error('读到了登记之外的图片：' + path); return PIXEL }, signal: controller.signal })
  const lease = (id, prepared) => ({ leaseId: `lease-${id}`, renderId: id, title: id, sha256: prepared.sha256, height: 340, html: prepared.html, images: prepared.images.map((image) => ({ mime: image.mime })) })
  let hostGeneration = 1
  const hostCalls = []
  const host = {
    getGeneration: () => hostGeneration,
    requestAtGeneration: async (method, params) => {
      if (method === 'htmlRenders.release') { hostCalls.push(method); return { ok: true } }
      if (method !== 'htmlRenders.acquire') throw new Error('夹具 Host 只提供 htmlRenders.acquire：' + method)
      const found = leases.get(`lease-${params.renderId}`)
      if (found === undefined) throw new Error('夹具 Host 没有这份租约：' + params.renderId)
      return found
    },
    cleanupHtmlRenderLease: async () => { hostCalls.push('htmlRenders.release') },
    request: async (method) => { hostCalls.push(method); return { ok: true } }
  }
  const prepared = { 'decoy-head': await prepare(DECOY_HEAD_SOURCE), 'no-head': await prepare(NO_HEAD_SOURCE) }
  const leases = new Map(['decoy-head', 'no-head'].map((id) => [`lease-${id}`, lease(id, prepared[id])]))
  const display = createHtmlRenderDisplay(host, new HtmlRenderFonts([resolve('src/renderer/src/assets/fonts')]), scheme)
  if (pluginMode) {
    const sandbox = new McpAppsSandbox(() => { throw new Error('夹具未登记 MCP Apps 资源') })
    const handleRender = display.handler()
    sandbox.install(request => display.matches(request.url) ? handleRender(request) : undefined)
  } else display.install()
  guardSubframeNavigation((navigation, contents) => display.matches(navigation.url) || display.matches(navigation.frameUrl)
    ? display.navigationAllowed(navigation, contents.id) : undefined)

  const facts = { subframeNavigations: [], mainNavigations: [], failedLoads: [], redirects: 0, downloads: 0, windows: 0 }
  uiSession.on('will-download', (event) => { facts.downloads += 1; event.preventDefault() })

  const win = new BrowserWindow({ show: false, width: 1100, height: 1160, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, preload: join(root, 'preload.cjs'), session: uiSession
  } })
  app.on('browser-window-created', () => { facts.windows += 1 })
  registerTrustedContents(win.webContents, 'main', hostUrl)
  registerHtmlRenderIpc({ host, getWindow: () => win }, display)
  const leaseOfUrl = (raw) => display.grants.leaseOf(raw) ?? ''
  const describe = (raw) => ({ protocol: raw.split(':')[0], path: raw.includes('page.html') ? 'page' : 'other', lease: leaseOfUrl(raw), known: display.allows(raw) })
  // 同生产：守卫在 registerTrustedContents 里先登记，这里后登记才读得到 defaultPrevented
  win.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) { facts.mainNavigations.push(event.url); return }
    const frame = event.frame
    facts.subframeNavigations.push({ ...describe(event.url), fromLease: frame === null ? '' : leaseOfUrl(frame.url), from: frame === null ? 'no-frame' : frame.url.split(':')[0], prevented: event.defaultPrevented })
  })
  win.webContents.on('did-fail-load', (_event, errorCode, _description, url, isMainFrame) => { if (!isMainFrame) facts.failedLoads.push({ errorCode, url }) })
  win.webContents.on('will-redirect', (event) => { if (!event.isMainFrame && !event.defaultPrevented) facts.redirects += 1 })
  // 同生产：弹窗一律不开（http(s) 外链交系统浏览器，这里不真开）
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('console-message', (event) => console.error('[page]', ('message' in event ? event.message : String(event)).slice(0, 240)))
  installApplicationPermissionHandlers(win.webContents.session, () => win.webContents)

  const hostDocument = `<!doctype html><html><head><meta charset="utf-8">__POLICY__</head><body style="margin:0;font:14px system-ui"><h2 id="status">对话内 HTML 可视化</h2><div id="blocks"></div><img id="lightbox" alt="" width="32" height="32"><script>${HOST_SCRIPT}</script></body></html>`
  const policy = contentSecurityPolicy({ inlineScripts: collectInlineScripts(hostDocument) })
  writeFileSync(hostHtmlPath, hostDocument.replace('__POLICY__', cspMetaTag(policy)))
  await win.loadURL(hostUrl)

  // 图表页依次尝试自导航到：未知 grant、另一个仍有效的 grant 的页面；回报之后再试外部地址
  const first = await win.webContents.executeJavaScript(`window.mountAll(${JSON.stringify(['decoy-head', 'no-head'])}, ${JSON.stringify(HTML_RENDER_DEFAULT_THEMES.dark)})`)
  leases.set('lease-chart', lease('chart', await prepare(CHART_SOURCE([UNKNOWN, first['decoy-head'].url.split('#')[0]]))))
  // 冻结成品留档，便于对照报告
  mkdirSync(join(root, 'pages'), { recursive: true })
  for (const item of leases.values()) writeFileSync(join(root, 'pages', `${item.renderId}.html`), item.html)
  const views = { ...first, chart: (await win.webContents.executeJavaScript(`window.mountAll(${JSON.stringify(['chart'])}, ${JSON.stringify(HTML_RENDER_DEFAULT_THEMES.dark)})`)).chart }

  const deadline = Date.now() + 20000
  let state
  while (Date.now() < deadline) {
    state = await win.webContents.executeJavaScript('window.probeState()')
    if (IDS.every((id) => state.probes[id] !== undefined)) break
    await sleep(100)
  }
  // 导航尝试是异步的：留出时间，再确认每份文档仍在运行；此时三块都在，先截图
  await sleep(1500)
  state = await win.webContents.executeJavaScript('window.probeState()')
  writeFileSync(join(root, 'screenshot.png'), (await win.webContents.capturePage()).toPNG())
  // 页面把自己导到外部地址：由夹具在图表页里发起（与页面自导航同一条路径），之后这份文档就没了
  const pageUrl = (id) => views[id].url.split('#')[0]
  const chartFrame = win.webContents.mainFrame.frames.find((frame) => frame.url === pageUrl('chart'))
  if (chartFrame === undefined) throw new Error('图表块的 frame 不在预期页面上')
  await chartFrame.executeJavaScript(`location.href = ${JSON.stringify(WEB)}; 0`)
  await sleep(1500)
  state = await win.webContents.executeJavaScript('window.probeState()')

  // 协议层事实：主进程经同一个 Session 取，走的是 iframe 相同的协议处理器
  const request = async (url, { method = 'GET', body, expect } = {}) => {
    const response = await uiSession.fetch(url, { ...(method === 'POST' ? { method, body } : {}), ...(method === 'HEAD' ? { method } : {}) })
    const bytes = method === 'HEAD' ? new ArrayBuffer(0) : await response.arrayBuffer()
    const type = response.headers.get('content-type') ?? ''
    return {
      status: response.status, type: response.headers.get('content-type'), csp: response.headers.get('content-security-policy'), cache: response.headers.get('cache-control'), bytes: bytes.byteLength,
      same: expect === undefined ? undefined : response.ok && type.includes('text/html') && new TextDecoder().decode(bytes) === expect
    }
  }
  const chartHtml = leases.get('lease-chart').html
  const protocol = {
    unknown: await request(UNKNOWN),
    malformed: await request(`${scheme}://not-a-token${domain}/page.html`),
    page: await request(pageUrl('chart'), { expect: chartHtml }),
    head: await request(pageUrl('chart'), { method: 'HEAD' }),
    post: await request(pageUrl('chart'), { method: 'POST', body: 'probe' }),
    image: await request(`${views.chart.imageUrlBase}0`),
    imageMissing: await request(`${views.chart.imageUrlBase}1`),
    otherPath: await request(`${pageUrl('chart').slice(0, -'page.html'.length)}other.txt`),
    // 受控字体：清单内的经本 grant 交付，清单外与已失效 grant 的一律取不到
    font: await request(`${pageUrl('chart').slice(0, -'page.html'.length)}font/inter`),
    fontUnknown: await request(`${pageUrl('chart').slice(0, -'page.html'.length)}font/not-a-font`),
    liveBefore: await request(pageUrl('decoy-head'), { expect: leases.get('lease-decoy-head').html })
  }
  const frameUrls = win.webContents.mainFrame.frames.map((frame) => frame.url)
  const lostFrame = win.webContents.mainFrame.frames.find((frame) => frame.url === WEB)
  let lostDocument = 'no-frame'
  if (lostFrame !== undefined) lostDocument = await lostFrame.executeJavaScript('document.documentElement.outerHTML.slice(0, 160)').catch((error) => 'unreadable:' + error.message)
  hostGeneration += 1
  protocol.hostGeneration = await request(pageUrl('chart'))
  hostGeneration = 1
  await win.webContents.executeJavaScript(`window.cogent.htmlRender.release({ leaseId: ${JSON.stringify(views['no-head'].leaseId)} }); 0`)
  protocol.released = await request(pageUrl('no-head'))
  protocol.liveAfter = await request(pageUrl('decoy-head'))
  await win.loadURL(hostUrl)
  protocol.documentGeneration = await request(pageUrl('decoy-head'))

  // 判定
  const failures = []
  const expect = (label, ok) => { if (!ok) failures.push(label) }
  const starts = (value, prefix) => typeof value === 'string' && value.startsWith(prefix)
  // 拒绝的三种写法：Notification 的 'denied'、同步抛错与 Promise 拒绝
  const refused = (value) => value === 'denied' || starts(value, 'denied:') || starts(value, 'blocked:')
  const dark = HTML_RENDER_DEFAULT_THEMES.dark
  const themed = (probe) => probe.theme.background === dark.variables['--background'] && probe.theme.element === true && probe.theme.hash === '' && probe.theme.colorScheme === 'light dark'
  const BOOT = ['META', 'META', 'STYLE#cogent-theme', 'SCRIPT']
  for (const id of IDS) {
    expect(`${id} 成品的 charset 不在前 1024 字节`, leases.get(`lease-${id}`).html.slice(0, 1024).includes('<meta charset="utf-8">'))
    const probe = state.probes[id]
    if (probe === undefined) { expect(`${id} 页面未回报探针`, false); continue }
    expect(`${id} 探针脚本抛错：${probe.error ?? ''}`, probe.error === undefined)
    expect(`${id} Node 或 preload 泄入`, probe.require === 'undefined' && probe.cogent === 'undefined')
    expect(`${id} 来源不是 opaque：${probe.origin}`, probe.origin === 'null')
    expect(`${id} 主题未生效或片段未抹掉：${JSON.stringify(probe.theme)}`, themed(probe))
    expect(`${id} 探针标记不在或文档被换掉`, probe.marker === `alive:${id}` && probe.markerAfter === `alive:${id}`)
    expect(`${id} 访问到宿主 DOM`, starts(probe.parentDocument, 'blocked:'))
    expect(`${id} 用上了存储`, starts(probe.storage, 'blocked:') && starts(probe.cookies, 'blocked'))
    expect(`${id} eval 未被拦`, starts(probe.eval, 'denied:'))
    expect(`${id} 网络请求未被拦`, refused(probe.fetch) && probe.image === 'blocked' && probe.stylesheet === 'blocked')
    expect(`${id} Worker 跑起来了`, starts(probe.worker, 'blocked:'))
    expect(`${id} 嵌入文档未被拦`, probe.nested === 'blocked')
    expect(`${id} 弹窗或顶层导航未被拦`, probe.popup === 'blocked' && refused(probe.top))
    expect(`${id} 受守卫的自导航离开了夹具文档：${JSON.stringify(probe.selfNavigations)}`, Array.isArray(probe.selfNavigations) && probe.selfNavigations.length > 0 && probe.selfNavigations.every((value) => value === 'stayed'))
    expect(`${id} 表单提交未被拦`, probe.form === 'submitted')
    expect(`${id} 下载未被拦`, probe.download === 'clicked')
    for (const label of ['notification', 'geolocation', 'media', 'clipboard', 'fullscreen']) expect(`${id} ${label} 被放行`, refused(probe[label]))
    expect(`${id} CSP 事实不全：${JSON.stringify(probe.violations)}`, ['script-src:eval', 'connect-src:', 'img-src:', 'style-src', 'worker-src:', 'frame-src:'].every((value) => probe.violations.some((entry) => entry.startsWith(value))))
    expect(`${id} 高度未上报`, state.sizes[id] > 0 && state.heights[id] > 50)
    if (id !== 'chart') expect(`${id} 文档在导航尝试后不再运行`, Date.now() - state.pings[id] < 1000)
  }
  const chart = state.probes.chart ?? {}
  expect(`图表库未内联生效：${JSON.stringify(chart.chart)}`, (chart.chart?.library === 'object' || chart.chart?.library === 'function') && chart.chart?.canvas === true && chart.chart?.painted > 0 && chart.chart?.externalScripts === 0)
  expect(`本地图片未内嵌：${chart.localImage}`, chart.localImage === 'loaded:1x1:0')
  // 注入点反例：注释与脚本字符串里的假 <head> 不被当成插入点；真 head 有 bootstrap，没有 head 的补出 head
  const decoy = state.probes['decoy-head'] ?? {}, headless = state.probes['no-head'] ?? {}
  expect(`注释里的假 <head> 被当成插入点：${JSON.stringify(decoy.head)} ${JSON.stringify(decoy.commentBeforeHtml)}`, JSON.stringify(decoy.head) === JSON.stringify([...BOOT, 'META', 'TITLE']) && String(decoy.commentBeforeHtml).includes('<head>'))
  expect(`没有 head 时的落点不对：${JSON.stringify(headless.head)} ${JSON.stringify(headless.scripts)}`, JSON.stringify(headless.head) === JSON.stringify([...BOOT, 'SCRIPT']) && JSON.stringify(headless.scripts) === JSON.stringify(['HEAD:bootstrap', 'HEAD:page', 'BODY:page']))
  expect(`head 之后的脚本字符串被改坏：${headless.decoy}`, headless.decoy === '6')
  expect(`放大查看的登记图片取不到：${state.lightbox}`, state.lightbox === 'loaded:1x1')
  // 宿主页的内联脚本按生产 CSP 的哈希放行才装得上 probeState；这里再核对文档里带的就是生产策略
  expect(`主文档 CSP 不符：${state.policy}`, typeof state.probes === 'object' && state.policy === policy && policy.includes('cogent-html:') && state.cogent === 'object')
  // 外部地址自导航：父文档 frame-src 先拦下（守卫看不到这次导航），Chromium 在该 frame 落错误页；渲染端经专属 IPC 收到丢失通知
  expect(`外部地址自导航后 frame 丢失通知不符：${JSON.stringify(state.lost)}`, JSON.stringify(state.lost) === JSON.stringify([views.chart.leaseId]))
  expect(`外部地址自导航后 frame 不在预期位置：${JSON.stringify(frameUrls)}`, frameUrls.includes(WEB) && frameUrls.includes(pageUrl('decoy-head')) && frameUrls.includes(pageUrl('no-head')))

  const pageCsp = htmlRenderPageCsp(pageUrl('chart').split('/page.html')[0])
  expect(`页面响应不符：${JSON.stringify(protocol.page)}`, protocol.page.status === 200 && protocol.page.type === 'text/html; charset=utf-8' && protocol.page.csp === pageCsp && protocol.page.cache === 'no-store' && protocol.page.bytes === Buffer.byteLength(chartHtml) && protocol.page.same === true)
  expect('HEAD 响应不符', protocol.head.status === 200 && protocol.head.csp === pageCsp && protocol.head.bytes === 0)
  expect('未知 grant 不是 403', protocol.unknown.status === 403 && protocol.malformed.status === 403)
  expect(`图片响应不符：${JSON.stringify(protocol.image)}`, protocol.image.status === 200 && protocol.image.type === 'image/png' && protocol.image.csp === htmlRenderAssetCsp() && protocol.image.bytes === PIXEL.byteLength)
  expect('越界路径不是 404', protocol.imageMissing.status === 404 && protocol.otherPath.status === 404 && protocol.fontUnknown.status === 404)
  expect(`受控字体响应不符：${JSON.stringify(protocol.font)}`, protocol.font.status === 200 && protocol.font.type === 'font/woff2' && protocol.font.bytes > 100_000)
  expect('非 GET/HEAD 不是 405', protocol.post.status === 405)
  expect('Host 换代后旧授权仍可取', protocol.liveBefore.status === 200 && protocol.liveBefore.same === true && protocol.hostGeneration.status === 403)
  expect('释放租约后仍可取', protocol.released.status === 403 && protocol.liveAfter.status === 200)
  expect('文档换代后旧授权仍可取', protocol.documentGeneration.status === 403)
  expect(`释放租约没有转告 Host：${JSON.stringify(hostCalls)}`, hostCalls.includes('htmlRenders.release'))
  const allowed = facts.subframeNavigations.filter((item) => !item.prevented)
  expect(`子 frame 有计划外的获准导航：${JSON.stringify(allowed)}`, allowed.length === IDS.length && allowed.every((item) => item.known && item.lease !== '' && item.path === 'page' && (item.from === '' || item.from === 'about:')))
  expect(`未知 grant 的自导航没被守卫拦下：${JSON.stringify(facts.subframeNavigations)}`, facts.subframeNavigations.some((item) => item.prevented && item.known === false && item.path === 'page'))
  expect('换到另一个有效 grant 的自导航没被拦下', facts.subframeNavigations.some((item) => item.prevented && item.known && item.lease === views['decoy-head'].leaseId && item.fromLease === views.chart.leaseId))
  expect(`主文档被导航：${JSON.stringify(facts.mainNavigations)}`, facts.mainNavigations.every((url) => url === hostUrl) && win.webContents.getURL() === hostUrl)
  expect(`下载、弹窗或子 frame 重定向发生：${facts.downloads}/${facts.windows}/${facts.redirects}`, facts.downloads === 0 && facts.windows === 0 && facts.redirects === 0)

  // ———— 页面主题桥与随包图表主题：明暗切换时图表自动重建、交互状态保留；主题对库默认灰阶的覆盖逐类按像素比 ————
  leases.set('lease-theme', lease('theme', await prepare(THEME_SOURCE)))
  leases.set('lease-matrix', lease('matrix', await prepare(MATRIX_SOURCE)))
  await win.webContents.executeJavaScript(`window.mountAll(${JSON.stringify(['theme', 'matrix'])}, ${JSON.stringify(HTML_RENDER_DEFAULT_THEMES.dark)}, 1500, false)`)
  const untilProbe = async (id, ready, ms = 20000) => {
    const end = Date.now() + ms
    let probe
    while (Date.now() < end) {
      probe = (await win.webContents.executeJavaScript('window.probeState()')).probes[id]
      if (probe !== undefined && ready(probe)) break
      await sleep(100)
    }
    return probe
  }
  const themeDark = await untilProbe('theme', (probe) => probe.phase === 'dark')
  // 同生产：主题变化经同一条消息交给页面，文档不重载；iframe 元素的明暗跟着应用走。取用明暗是宿主重算 iframe 元素样式时
  // 推给嵌入文档的（HTMLFrameOwnerElement::DidRecalcStyle），这个窗口不出帧，读一次布局把重算逼出来
  await win.webContents.executeJavaScript(`(() => { for (const frame of document.querySelectorAll('iframe[data-probe="theme"]')) { frame.style.colorScheme = 'light'; frame.contentWindow.postMessage(${JSON.stringify(htmlRenderThemeMessage(HTML_RENDER_DEFAULT_THEMES.light))}, '*'); void frame.offsetWidth; } return 0 })()`)
  const themeLight = await untilProbe('theme', (probe) => probe.phase === 'light')
  const matrix = await untilProbe('matrix', (probe) => Array.isArray(probe.leftover))
  const bridges = [...IDS, 'theme'].map((id) => (id === 'theme' ? [themeDark?.appearance, themeDark?.get] : state.probes[id]?.theme.bridge))
  expect(`页面主题桥没有就位或没有把颜色解析成 rgb()：${JSON.stringify(bridges)}`, bridges.every((bridge) => JSON.stringify(bridge.slice(0, 2)) === JSON.stringify(['dark', 'rgb(166,132,255)'])) && IDS.every((id) => JSON.stringify(state.probes[id]?.theme.bridge) === JSON.stringify(['dark', 'rgb(166,132,255)', '0.625rem', ''])))
  // 未销毁的实例 isDisposed() 给的是 undefined（库没有显式置 false）：只要不是 true 就还在
  const interacting = (report) => report?.disposed !== true && report.selected?.['利润'] === false && report.selected?.['销量'] === true && JSON.stringify(report.zoom) === JSON.stringify([[20, 60]])
  // 展示实例的页面根写 light dark，取用明暗随 iframe 元素：light-dark() 在深色下解析到深色那一边、切到浅色后解析到浅色那一边。
  // 页内 prefers-color-scheme 的结论同样取自 iframe 元素：跟应用走
  expect(`深色下图表没有取到随包主题：${JSON.stringify(themeDark)}`, themeDark?.phase === 'dark' && themeDark.colorScheme === 'light dark' && themeDark.lightDark === 'rgb(238, 238, 238)' && themeDark.prefersDark === true && themeDark.events === 0 && themeDark.dominant === '166,132,255' && interacting(themeDark))
  expect(`明暗切换后图表没有自动重建或丢了交互状态：${JSON.stringify(themeLight)}`, themeLight?.phase === 'light' && themeLight.get === 'rgb(127,34,254)' && themeLight.colorScheme === 'light dark' && themeLight.lightDark === 'rgb(17, 17, 17)' && themeLight.prefersDark === false && themeLight.events === 1 && themeLight.dominant === '127,34,254' && interacting(themeLight))
  expect(`随包主题没有接管库的默认灰阶：${JSON.stringify(matrix?.leftover)}`, Array.isArray(matrix?.leftover) && matrix.leftover.length === MATRIX_CHARTS.length && matrix.leftover.every(([, leftover]) => leftover === 0))

  // ———— 隐藏预览执行器：生产实现（executor.ts、字体通道、协议源）在真壳里跑，核对截图、测量、网络层与收尾 ————
  const executorResults = new Map()
  // 执行器页面的控制台由夹具直接监听，不受回执的 20 条上限约束：页面事实（FACTS / NET）经这里回报
  const executorConsole = []
  app.on('web-contents-created', (_event, contents) => { contents.on('console-message', (details) => { executorConsole.push(details.message) }) })
  const executorHost = {
    confirmHtmlPreview: async (result, generation) => { executorResults.set(result.requestId, { ...result, generation }) },
    confirmHtmlMeasure: async (result, generation) => { executorResults.set(result.requestId, { ...result, generation }) }
  }
  // 夹具的本地计数器：页面任何一条出网通道打到这里都会被记下（普通请求与 WebSocket 升级都算）
  const netHits = []
  const netServer = createServer((request, response) => { netHits.push(request.url); response.end('x') })
  netServer.on('upgrade', (request) => { netHits.push(`upgrade ${request.url}`) })
  await new Promise((done) => netServer.listen(0, '127.0.0.1', done))
  const netPort = netServer.address().port
  const baseWindows = BrowserWindow.getAllWindows().length
  const runExecutor = (limits) => new HtmlRenderExecutor(executorHost, new HtmlRenderFonts([resolve('src/renderer/src/assets/fonts')]), limits, scheme)
  const executorGeneration = 41
  const submit = (executor, method, params) => { executor.handle({ method, params }, executorGeneration); return params.requestId }
  const until = async (predicate, ms) => { const end = Date.now() + ms; while (!predicate() && Date.now() < end) await sleep(20); return predicate() }
  const settledResult = async (id, ms = 25000) => { await until(() => executorResults.has(id), ms); return executorResults.get(id) }
  const idle = (executor) => until(() => executor.pending === 0 && executor.grants === 0 && BrowserWindow.getAllWindows().length === baseWindows, 8000)
  const executorPages = new Map()
  const executorHtml = async (source) => { if (!executorPages.has(source)) executorPages.set(source, (await prepare(source)).html); return executorPages.get(source) }
  /** 截图事实：尺寸、亮色像素、图表柱色像素（随包主题的 --chart-1：深色 rgb(166,132,255)、浅色 rgb(127,34,254)；位图字节序两种读法都认）。 */
  const DARK_BAR = [166, 132, 255], LIGHT_BAR = [127, 34, 254]
  const pngFacts = (base64) => {
    const png = Buffer.from(base64, 'base64')
    const image = nativeImage.createFromBuffer(png)
    const { width, height } = image.getSize()
    const bitmap = image.toBitmap()
    // 容差 6：柱子的内部是纯色；容差放宽到 14 时，浅色柱子的抗锯齿边缘会落进深色柱色的邻域
    const near = (a, b, c, color) => (Math.abs(a - color[0]) < 6 && Math.abs(b - color[1]) < 6 && Math.abs(c - color[2]) < 6) || (Math.abs(c - color[0]) < 6 && Math.abs(b - color[1]) < 6 && Math.abs(a - color[2]) < 6)
    let lit = 0, bars = 0, lightBars = 0
    for (let i = 0; i + 3 < bitmap.length; i += 4) {
      const a = bitmap[i], b = bitmap[i + 1], c = bitmap[i + 2]
      if (a + b + c > 240) lit += 1
      if (near(a, b, c, DARK_BAR)) bars += 1
      if (near(a, b, c, LIGHT_BAR)) lightBars += 1
    }
    return { width, height, bytes: png.length, lit, bars, lightBars }
  }
  const CHART_EXEC_SOURCE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>季度销量</title>
<style>
body { font-family: var(--font-sans); margin: 0; }
#chart { height: 240px; }
.box { display: inline-block; width: 120px; height: 60px; margin: 4px; background: var(--chart-1); }
@keyframes slide { from { width: 10px } to { width: 600px } }
#bar { height: 8px; background: var(--chart-2); animation: slide 0.9s linear forwards }
</style>
<script src="https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js"></script>
</head><body>
<h3>季度销量</h3><div id="chart"></div>
<p>中文正文 Inter 123 <b>粗体</b> <code>const x = 1</code></p><div id="bar"></div>
<script>
var chart = echarts.initCogent(document.getElementById('chart'), function () {
  return { animation: false, title: { text: '销量（万件）', left: 'center' }, xAxis: { type: 'category', data: ['一季度', '二季度', '三季度', '四季度'] }, yAxis: { type: 'value' }, series: [{ name: '销量', type: 'bar', data: [120, 200, 150, 80] }] };
});
for (var i = 0; i < 24; i += 1) { var box = document.createElement('div'); box.className = 'box'; document.body.appendChild(box); }
var frames = 0, started = performance.now();
(function tick() { frames += 1; if (performance.now() - started < 500) requestAnimationFrame(tick); })();
console.warn('一条警告');
setTimeout(function () { throw new Error('迟到的异步错误'); }, 0);
setTimeout(function () {
  var faces = [];
  document.fonts.forEach(function (face) { faces.push(face.family + ':' + face.weight + ':' + face.status); });
  // used 是取用明暗（light-dark() 实际解析到哪一边）
  var probe = document.createElement('i'); probe.style.cssText = 'color:light-dark(#fafbf9, #121111)'; document.documentElement.appendChild(probe);
  var used = getComputedStyle(probe).color; probe.remove(); used = used === 'rgb(18, 17, 17)' ? 'dark' : used === 'rgb(250, 251, 249)' ? 'light' : used;
  console.log('FACTS ' + JSON.stringify({ frames: frames, dpr: devicePixelRatio, width: innerWidth, height: innerHeight, visibility: document.visibilityState, origin: window.origin, rtc: typeof RTCPeerConnection, alert: alert.toString(), faces: faces, appearance: window.cogentTheme.appearance, scheme: getComputedStyle(document.documentElement).colorScheme, used: used, prefersDark: matchMedia('(prefers-color-scheme: dark)').matches, chart1: window.cogentTheme.get('--chart-1') }));
}, 600);
</script>
</body></html>`
  const FLOOD_EXEC_SOURCE = `<!doctype html><html><head><meta charset="utf-8"></head><body><p>控制台洪泛</p><script>
for (var i = 0; i < 25; i += 1) { console.log('flood ' + i); }
</script></body></html>`
  // 出网尝试：页面用能想到的每条通道打本地计数器；一条进度条动画把截图拖到结果回报之后
  const NET_EXEC_SOURCE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>@keyframes slide { from { width: 10px } to { width: 600px } } #bar { height: 8px; background: var(--chart-2); animation: slide 0.9s linear forwards }</style>
</head><body><p>网络层</p><div id="bar"></div><span id="marker">alive</span><script>
var out = {}, base = 'http://127.0.0.1:${netPort}/';
function attempt(label, run) { try { var value = run(); out[label] = value === undefined ? 'returned' : String(value); } catch (error) { out[label] = 'throw:' + error.name; } }
attempt('fetch', function () { fetch(base + 'fetch').then(function () {}, function (error) { out.fetchDone = error.name; }); });
attempt('xhr', function () { var x = new XMLHttpRequest(); x.open('GET', base + 'xhr'); x.onloadend = function () { out.xhrDone = x.status; }; x.send(); });
attempt('image', function () { var img = new Image(); img.onload = function () { out.imageDone = 'load'; }; img.onerror = function () { out.imageDone = 'error'; }; img.src = base + 'image'; });
attempt('beacon', function () { return navigator.sendBeacon(base + 'beacon'); });
attempt('websocket', function () { new WebSocket('ws://127.0.0.1:${netPort}/ws'); });
attempt('script', function () { var s = document.createElement('script'); s.src = base + 'script.js'; document.body.appendChild(s); });
attempt('stylesheet', function () { var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = base + 'style.css'; document.head.appendChild(l); });
attempt('iframe', function () { var f = document.createElement('iframe'); f.src = base + 'frame'; document.body.appendChild(f); });
attempt('preconnect', function () { var l = document.createElement('link'); l.rel = 'preconnect'; l.href = base; document.head.appendChild(l); });
attempt('dns', function () { var l = document.createElement('link'); l.rel = 'dns-prefetch'; l.href = 'http://cogent-probe.invalid/'; document.head.appendChild(l); });
attempt('media', function () { var v = document.createElement('video'); v.src = base + 'media.mp4'; document.body.appendChild(v); return v.play(); });
attempt('popup', function () { return window.open(base + 'popup'); });
attempt('form', function () { var form = document.createElement('form'); form.action = base + 'form'; form.method = 'post'; document.body.appendChild(form); form.submit(); });
attempt('navigate', function () { location.href = base + 'navigate'; });
attempt('refresh', function () { var m = document.createElement('meta'); m.httpEquiv = 'refresh'; m.content = '0;url=' + base + 'refresh'; document.head.appendChild(m); });
attempt('eventsource', function () { new EventSource(base + 'events'); });
attempt('rtc', function () { return typeof RTCPeerConnection; });
setTimeout(function () { console.log('NET ' + JSON.stringify(out) + ' marker=' + document.getElementById('marker').textContent); }, 800);
</script></body></html>`
  // 约 5000px 的长页，两张图表分别在 0 与约 2200px：分段截图要能带到第二张
  const LONG_EXEC_SOURCE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>body { margin: 0; font-family: var(--font-sans); } .chart { height: 240px; }</style>
<script src="https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js"></script>
</head><body>
<div class="chart" id="c0"></div><div style="height: 1900px"></div><p id="mid">第二段起点</p><div class="chart" id="c1"></div><div style="height: 4600px"></div><p>末尾</p>
<script>
['c0', 'c1'].forEach(function (id) { echarts.initCogent(document.getElementById(id), function () { return { animation: false, xAxis: { type: 'category', data: ['a', 'b', 'c', 'd'] }, yAxis: { type: 'value' }, series: [{ type: 'bar', data: [120, 200, 150, 80] }] }; }); });
</script></body></html>`
  const HANG_EXEC_SOURCE = '<!doctype html><html><head><script>while (true) {}</script></head><body>hang</body></html>'
  const executorTheme = (appearance = 'dark') => ({ appearance, variables: HTML_RENDER_DEFAULT_THEMES[appearance].variables })
  const previewCall = (html, extra = {}) => ({ requestId: randomUUID(), html, theme: executorTheme('dark'), width: 728, offsetY: 0, ...extra })

  const main = runExecutor()
  const executorChartHtml = await executorHtml(CHART_EXEC_SOURCE)
  const executor = { drawing: {} }
  // 1. 中文图表截图：内联 JS、随包字体、canvas 与控制台
  const chartStarted = Date.now()
  const chartId = submit(main, 'html.preview.request', previewCall(executorChartHtml))
  const chartResult = await settledResult(chartId)
  executor.previewMs = Date.now() - chartStarted
  const floodId = submit(main, 'html.preview.request', previewCall(await executorHtml(FLOOD_EXEC_SOURCE)))
  const netId = submit(main, 'html.preview.request', previewCall(await executorHtml(NET_EXEC_SOURCE)))
  const longId = submit(main, 'html.preview.request', previewCall(await executorHtml(LONG_EXEC_SOURCE), { offsetY: 2000 }))
  const measureStarted = Date.now()
  const measureId = submit(main, 'html.measure.request', { requestId: randomUUID(), html: executorChartHtml, theme: executorTheme('light'), widths: [...HTML_RENDER_LIMITS.measureWidths] })
  const floodResult = await settledResult(floodId)
  const netResult = await settledResult(netId)
  const longResult = await settledResult(longId)
  const measureResult = await settledResult(measureId)
  executor.measureMs = Date.now() - measureStarted
  executor.mainIdle = await idle(main)
  // 同一张页面按浅色外观再预览一次：外观经地址片段交给页面，图表配色随主题桥取到浅色的一套
  const lightId = submit(main, 'html.preview.request', previewCall(executorChartHtml, { theme: executorTheme('light') }))
  const lightResult = await settledResult(lightId)
  executor.mainIdle = (await idle(main)) && executor.mainIdle
  // 2. 取消在途的死循环页面：窗口与授权都要收回
  const cancelId = submit(main, 'html.preview.request', previewCall(await executorHtml(HANG_EXEC_SOURCE)))
  await sleep(400)
  executor.duringCancel = { pending: main.pending, grants: main.grants, windows: BrowserWindow.getAllWindows().length - baseWindows }
  main.handle({ method: 'html.preview.cancel', params: { requestId: cancelId } }, executorGeneration)
  const cancelStarted = Date.now()
  executor.cancelled = await idle(main)
  executor.cancelMs = Date.now() - cancelStarted
  executor.cancelResult = executorResults.get(cancelId) ?? 'none'
  // 3. 超时：短预算的执行器，死循环页面到期回执；窗口与授权收回
  const quick = runExecutor({ previewTimeoutMs: 1500 })
  const timeoutStarted = Date.now()
  const timeoutId = submit(quick, 'html.preview.request', previewCall(await executorHtml(HANG_EXEC_SOURCE)))
  const timeoutResult = await settledResult(timeoutId, 8000)
  executor.timeoutMs = Date.now() - timeoutStarted
  executor.timedOut = await idle(quick)
  // 4. 单名额：排队中的请求被取消不留痕迹；dispose 收走在途任务
  const solo = runExecutor({ previews: 1 })
  const busyId = submit(solo, 'html.preview.request', previewCall(await executorHtml(HANG_EXEC_SOURCE)))
  const queuedId = submit(solo, 'html.preview.request', previewCall(executorChartHtml))
  executor.queued = { pending: solo.pending, grants: solo.grants }
  solo.handle({ method: 'html.preview.cancel', params: { requestId: queuedId } }, executorGeneration)
  executor.queuedCancelled = { pending: solo.pending, grants: solo.grants }
  solo.handle({ method: 'html.preview.cancel', params: { requestId: busyId } }, executorGeneration)
  executor.soloIdle = await idle(solo)
  const disposalId = submit(solo, 'html.preview.request', previewCall(await executorHtml(HANG_EXEC_SOURCE)))
  await sleep(300)
  solo.dispose()
  executor.disposed = await idle(solo)
  main.dispose()
  quick.dispose()
  await new Promise((done) => netServer.close(done))
  if (chartResult?.pngBase64 !== undefined) writeFileSync(join(root, 'executor-chart.png'), Buffer.from(chartResult.pngBase64, 'base64'))
  if (longResult?.pngBase64 !== undefined) writeFileSync(join(root, 'executor-long.png'), Buffer.from(longResult.pngBase64, 'base64'))
  const chartPng = chartResult?.pngBase64 === undefined ? undefined : pngFacts(chartResult.pngBase64)
  const longPng = longResult?.pngBase64 === undefined ? undefined : pngFacts(longResult.pngBase64)
  const lightPng = lightResult?.pngBase64 === undefined ? undefined : pngFacts(lightResult.pngBase64)
  // 行形如「前缀 + JSON」或「前缀 + JSON + marker=…」
  const factsLine = (prefix) => { const hit = executorConsole.find((text) => text.startsWith(prefix)); if (hit === undefined) return undefined; const [json, marker] = hit.slice(prefix.length).split(' marker='); return marker === undefined ? JSON.parse(json) : { ...JSON.parse(json), marker } }
  // 某次预览回执里的页面事实行
  const factsOf = (result) => { const hit = result?.console?.find((entry) => entry.text.startsWith('FACTS ')); return hit === undefined ? undefined : JSON.parse(hit.text.slice('FACTS '.length)) }
  const chartFacts = factsLine('FACTS ')
  const netFacts = factsLine('NET ')
  executor.drawing = {
    offscreen: true, gpu: app.getGPUFeatureStatus(), displayScale: screen.getPrimaryDisplay().scaleFactor,
    display: screen.getPrimaryDisplay().size, accel: ACCEL, page: chartFacts, lightPage: factsOf(lightResult), chartPng, lightPng, longPng, net: netFacts, netHits
  }
  executor.results = {
    chart: chartResult === undefined ? 'none' : { width: chartResult.width, contentHeight: chartResult.contentHeight, capturedTop: chartResult.capturedTop, capturedHeight: chartResult.capturedHeight, generation: chartResult.generation, console: chartResult.console, consoleDropped: chartResult.consoleDropped },
    flood: floodResult === undefined ? 'none' : { count: floodResult.console?.length, dropped: floodResult.consoleDropped },
    long: longResult === undefined ? 'none' : { width: longResult.width, contentHeight: longResult.contentHeight, capturedTop: longResult.capturedTop, capturedHeight: longResult.capturedHeight, error: longResult.error },
    light: lightResult === undefined ? 'none' : { width: lightResult.width, contentHeight: lightResult.contentHeight, capturedHeight: lightResult.capturedHeight, error: lightResult.error },
    measure: measureResult, timeout: timeoutResult
  }

  // ———— 隐藏预览执行器 ————
  const pageFacts = executor.drawing.page ?? {}
  expect(`执行器没有回预览结果：${JSON.stringify(chartResult?.error ?? chartResult)}`, chartResult?.error === undefined && typeof chartResult?.pngBase64 === 'string')
  expect(`截图尺寸不是布局尺寸或没带到图表：${JSON.stringify(chartPng)}`, chartPng?.width === 728 && chartPng?.height === chartResult?.capturedHeight && chartPng?.bars > 3000 && chartPng?.lit > chartPng?.bars)
  expect(`内联脚本没有执行或页面事实不符：${JSON.stringify(pageFacts)}`, pageFacts.width === 728 && Math.abs(pageFacts.dpr - 1) < 1e-6 && pageFacts.visibility === 'visible' && pageFacts.origin === 'null' && pageFacts.rtc === 'undefined' && pageFacts.alert === 'function(){}' && pageFacts.frames >= 20)
  // 预览在帧外出图，页面根的明暗写死成主题的那一个：取用明暗按主题解析，不随系统。
  // 页内 prefers-color-scheme 则是顶层文档的结论（跟系统）：同一张页面按深色、浅色各出一次图，它两次相同、不随主题
  expect(`预览的外观没有经主题桥交到图表：${JSON.stringify([pageFacts.appearance, pageFacts.scheme, pageFacts.used, pageFacts.prefersDark, pageFacts.chart1])} ${JSON.stringify([executor.drawing.lightPage?.appearance, executor.drawing.lightPage?.scheme, executor.drawing.lightPage?.used, executor.drawing.lightPage?.prefersDark, executor.drawing.lightPage?.chart1, lightPng])}`, pageFacts.appearance === 'dark' && pageFacts.scheme === 'dark' && pageFacts.used === 'dark' && pageFacts.chart1 === 'rgb(166,132,255)' && chartPng?.lightBars === 0 && executor.drawing.lightPage?.appearance === 'light' && executor.drawing.lightPage?.scheme === 'light' && executor.drawing.lightPage?.used === 'light' && executor.drawing.lightPage?.chart1 === 'rgb(127,34,254)' && typeof pageFacts.prefersDark === 'boolean' && executor.drawing.lightPage?.prefersDark === pageFacts.prefersDark && lightPng?.width === 728 && lightPng?.bars === 0 && lightPng?.lightBars > 3000 && executor.results.light.error === undefined)
  expect(`随包字体没有经字体通道装载：${JSON.stringify(pageFacts.faces)}`, Array.isArray(pageFacts.faces) && ['Inter:100 900:loaded', 'HarmonyOS Sans SC:400:loaded', 'HarmonyOS Sans SC:700:loaded', 'JetBrains Mono:100 800:loaded'].every((face) => pageFacts.faces.includes(face)))
  const consoleTexts = (chartResult?.console ?? []).map((entry) => `${entry.level}:${entry.text}`)
  expect(`控制台没带回页面的警告与异步错误：${JSON.stringify(consoleTexts)}`, consoleTexts.includes('warning:一条警告') && consoleTexts.some((text) => text.startsWith('error:Uncaught Error: 迟到的异步错误')))
  expect(`控制台混进了开发态的 Electron 安全告警：${JSON.stringify(consoleTexts)}`, consoleTexts.every((text) => !text.includes('Electron Security Warning')))
  expect(`控制台上限不符：${JSON.stringify(executor.results.flood)}`, executor.results.flood.count === 20 && executor.results.flood.dropped === 5)
  // 出网：本地计数器一次都没被打到，页面自己也还在
  expect(`执行器放出了网络请求：${JSON.stringify(netHits)}`, netHits.length === 0)
  expect(`出网尝试的页面事实不符：${JSON.stringify(executor.drawing.net)}`, executor.drawing.net?.marker === 'alive' && executor.drawing.net?.rtc === 'undefined' && executor.drawing.net?.fetchDone === 'TypeError' && executor.drawing.net?.imageDone === 'error' && executor.drawing.net?.popup === 'null' && executor.drawing.net?.xhrDone === 0)
  expect(`长页分段截图不符：${JSON.stringify(executor.results.long)} ${JSON.stringify(longPng)}`, executor.results.long.error === undefined && executor.results.long.capturedTop === 2000 && executor.results.long.capturedHeight === 4000 && longPng?.width === 728 && longPng?.height === 4000 && longPng?.bars > 3000)
  expect(`多宽测量不符：${JSON.stringify(measureResult)}`, measureResult?.error === undefined && JSON.stringify(measureResult.heights.map(([width]) => width)) === JSON.stringify(HTML_RENDER_LIMITS.measureWidths) && measureResult.heights.every(([, height]) => height >= 300 && height <= 2000) && executor.measureMs < HTML_RENDER_LIMITS.measureTimeoutMs)
  expect(`预览或测量超预算：${executor.previewMs}ms / ${executor.measureMs}ms`, executor.previewMs < HTML_RENDER_LIMITS.previewTimeoutMs)
  expect(`取消前执行器没有在途任务与窗口：${JSON.stringify(executor.duringCancel)}`, executor.duringCancel.pending === 1 && executor.duringCancel.grants === 1 && executor.duringCancel.windows >= 1)
  expect(`取消后窗口、授权或在途任务有残留（${executor.cancelMs}ms）：${JSON.stringify(executor.cancelResult)}`, executor.cancelled && executor.cancelMs < 3000 && executor.cancelResult === 'none')
  expect(`超时没有回执或回执不符：${JSON.stringify(timeoutResult)}`, typeof timeoutResult?.error === 'string' && timeoutResult.error.includes('超过 1.5 秒') && timeoutResult.pngBase64 === undefined && executor.timedOut && executor.timeoutMs < 6000)
  expect(`单名额下排队状态不符：${JSON.stringify(executor.queued)} → ${JSON.stringify(executor.queuedCancelled)}`, executor.queued.pending === 2 && executor.queued.grants === 2 && executor.queuedCancelled.pending === 1 && executor.queuedCancelled.grants === 1)
  expect('dispose 之后窗口或授权有残留', executor.disposed && executor.soloIdle)
  expect(`回执没有带上发起时的 Host 代次：${chartResult?.generation}`, chartResult?.generation === executorGeneration)

  const summary = {
    electron: process.versions.electron, chrome: process.versions.chrome, accel: ACCEL, scheme, violations: chart.violations,
    head: { 'decoy-head': decoy.head, 'no-head': headless.head }, chart: chart.chart, localImage: chart.localImage, lightbox: state.lightbox, heights: state.heights,
    protocol: Object.fromEntries(Object.entries(protocol).map(([key, value]) => [key, value.status])),
    subframeNavigations: facts.subframeNavigations, failedLoads: facts.failedLoads, lost: state.lost, lostDocument,
    theme: { dark: themeDark, light: themeLight, bridge: state.probes.chart?.theme.bridge, matrix: matrix?.leftover },
    executor: { previewMs: executor.previewMs, measureMs: executor.measureMs, cancelMs: executor.cancelMs, timeoutMs: executor.timeoutMs, page: executor.drawing.page, chartPng, longPng, netHits, results: executor.results, failures }
  }
  writeFileSync(join(root, 'report.json'), JSON.stringify({ ...summary, drawing: executor.drawing, probes: state.probes, facts }, null, 2))
  if (failures.length > 0) throw new Error(`cogent-html: 真壳合同失败：\n- ${failures.join('\n- ')}`)
  console.log('HTML_RENDER_ELECTRON_OK ' + JSON.stringify(summary))
  win.destroy()
  app.quit()
}

void app.whenReady().then(() => {
  const uiSession = pluginMode ? session.fromPartition('cogent-html-plugin-probe') : session.defaultSession
  const instance = pluginMode ? { uiSession, rendererRoot: root, contents: new Set(), handlers: new Map(), disposers: [], signal: new AbortController().signal } : undefined
  return inDesktopInstance(instance, () => runProbe(uiSession))
}).catch((error) => { console.error(error); app.exit(1) })
