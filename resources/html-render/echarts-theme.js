/*
 * Cogent 随包图表库的主题桥（对话内 HTML 可视化）。
 *
 * 把页面当前的主题变量登记成 ECharts 主题 `cogent`，并给页面一个入口 echarts.initCogent(el, build)：
 * build 返回图表选项，首次与每次明暗切换时各调用一次，图表因此跟随应用主题。文字、图例、坐标轴、提示框、
 * 工具箱、缩放条和配色都取自主题变量。颜色一律经 window.cogentTheme.get 解析成 rgb()/rgba()：ECharts 要能
 * 解析颜色（悬停提亮、透明度），直接给 CSS 变量字符串会让悬停元素消失、文字色不生效。
 *
 * 键的覆盖面对着 ECharts 6.1.0 合并后选项里的默认颜色逐项核对（scripts/probes/check-html-render-electron.mjs
 * 的图表矩阵按像素复核）：库默认值都是为浅色背景准备的灰阶，深色下只剩数据本身的颜色（K 线红绿、热力色带）。
 * 落在色块内部的标签（矩形树图、旭日图）取页面背景色：色块是相对背景挑过的，背景色的字在明暗两种外观下都读得清。
 *
 * 只登记主题、挂这一个入口，不改动 echarts 的任何现有接口；想自己控制重建的页面照常用 echarts.init(el, 'cogent')，
 * 在 window 的 cogent:themechange 事件里重新 init。随包文件由 Host 按清单核验后内联在库之后（src/host/runtime/html-render/）。
 */
(function () {
  'use strict'
  var bridge = window.cogentTheme
  if (!bridge || typeof echarts === 'undefined' || typeof echarts.registerTheme !== 'function') return
  function theme() {
    var get = function (name) { return bridge.get(name) }
    var foreground = get('--foreground')
    var muted = get('--muted-foreground')
    var border = get('--border')
    var card = get('--card')
    var background = get('--background')
    // 主题变量都是不透明的：选区、阴影、未选中项这类要透明度的地方自己配
    var alpha = function (color, value) {
      var parts = /^rgba?\(([^)]+)\)/.exec(color)
      if (!parts) return color
      return 'rgba(' + parts[1].split(',').slice(0, 3).join(',') + ',' + value + ')'
    }
    var band = alpha(foreground, 0.06)
    var faded = alpha(foreground, 0.3)
    var axis = {
      axisLine: { lineStyle: { color: border } },
      axisTick: { lineStyle: { color: border } },
      minorTick: { lineStyle: { color: border } },
      axisLabel: { color: muted },
      splitLine: { lineStyle: { color: border } },
      minorSplitLine: { lineStyle: { color: border } },
      splitArea: { areaStyle: { color: ['transparent', band] } },
      breakArea: { itemStyle: { color: background, borderColor: border } }
    }
    var pointer = {
      lineStyle: { color: muted },
      crossStyle: { color: muted },
      shadowStyle: { color: alpha(foreground, 0.1) },
      label: { color: background, backgroundColor: foreground }
    }
    var outlined = { itemStyle: { borderColor: background }, select: { itemStyle: { borderColor: muted } } }
    var inlaid = { label: { color: background }, itemStyle: { borderColor: background } }
    return {
      color: ['--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5', '--chart-6'].map(get),
      backgroundColor: 'transparent',
      textStyle: { color: foreground },
      title: { textStyle: { color: foreground }, subtextStyle: { color: muted }, borderColor: border },
      legend: {
        textStyle: { color: foreground },
        borderColor: border,
        inactiveColor: faded,
        inactiveBorderColor: faded,
        lineStyle: { inactiveColor: faded },
        pageTextStyle: { color: muted },
        pageIconColor: foreground,
        pageIconInactiveColor: faded,
        selectorLabel: { color: muted, borderColor: border },
        emphasis: { selectorLabel: { color: foreground } }
      },
      tooltip: {
        backgroundColor: card,
        borderColor: border,
        textStyle: { color: get('--card-foreground') },
        axisPointer: pointer
      },
      axisPointer: pointer,
      grid: { borderColor: border },
      categoryAxis: axis,
      valueAxis: axis,
      logAxis: axis,
      timeAxis: axis,
      radar: {
        axisName: { color: foreground },
        axisLabel: { color: muted },
        axisLine: { lineStyle: { color: border } },
        splitLine: { lineStyle: { color: border } },
        splitArea: { areaStyle: { color: ['transparent', band] } }
      },
      parallelAxis: {
        axisName: { color: foreground },
        axisLabel: { color: muted },
        axisLine: { lineStyle: { color: border } },
        splitLine: { lineStyle: { color: border } },
        minorSplitLine: { lineStyle: { color: border } },
        splitArea: { areaStyle: { color: ['transparent', band] } },
        breakArea: { itemStyle: { color: background, borderColor: border } },
        areaSelectStyle: { color: alpha(foreground, 0.15), borderColor: faded }
      },
      dataZoom: {
        borderColor: border,
        fillerColor: alpha(foreground, 0.08),
        dataBackground: { lineStyle: { color: alpha(foreground, 0.4) }, areaStyle: { color: alpha(foreground, 0.2) } },
        selectedDataBackground: { lineStyle: { color: alpha(foreground, 0.7) }, areaStyle: { color: alpha(foreground, 0.4) } },
        handleStyle: { color: card, borderColor: muted },
        moveHandleStyle: { color: alpha(foreground, 0.5) },
        textStyle: { color: muted },
        brushStyle: { color: alpha(foreground, 0.15) },
        emphasis: { handleStyle: { borderColor: foreground }, moveHandleStyle: { color: foreground } }
      },
      toolbox: {
        borderColor: border,
        iconStyle: { borderColor: muted },
        emphasis: { iconStyle: { borderColor: foreground } },
        feature: {
          dataView: { backgroundColor: card, textColor: foreground, textareaColor: background, textareaBorderColor: border, buttonColor: foreground, buttonTextColor: background },
          saveAsImage: { connectedBackgroundColor: background },
          dataZoom: { brushStyle: { color: alpha(foreground, 0.12) } }
        }
      },
      visualMap: {
        textStyle: { color: muted },
        borderColor: border,
        inactiveColor: alpha(foreground, 0.2),
        handleStyle: { borderColor: muted },
        indicatorStyle: { borderColor: muted }
      },
      // 系列类型：主题键把每个系列的缺省值接过来
      // 折线用实心点：空心点在图例里的芯是库写死的白色，深色下是白点
      line: Object.assign({ symbol: 'circle' }, outlined),
      bar: outlined,
      scatter: outlined,
      effectScatter: outlined,
      // 饼图与桑基的标签自带深灰文字和白色描边，画在页面背景上，改回前景色
      pie: Object.assign({ label: { color: foreground } }, outlined),
      boxplot: { itemStyle: { color: card, borderColor: muted } },
      // 漏斗的标签缺省画在色块外面
      funnel: { label: { color: foreground }, itemStyle: { borderColor: background } },
      sunburst: inlaid,
      treemap: {
        label: { color: background },
        upperLabel: { color: background },
        itemStyle: { borderColor: background },
        breadcrumb: { itemStyle: { color: get('--muted'), textStyle: { color: muted } }, emphasis: { itemStyle: { color: alpha(foreground, 0.15) } } }
      },
      // 仪表盘的轨道、刻度与读数都画在页面背景上；锚点与进度条的描边取背景色
      gauge: {
        title: { color: foreground },
        detail: { color: foreground, borderColor: border },
        axisLabel: { color: muted },
        axisTick: { lineStyle: { color: muted } },
        splitLine: { lineStyle: { color: muted } },
        axisLine: { lineStyle: { color: [[1, get('--muted')]] } },
        anchor: { itemStyle: { color: background } },
        progress: { itemStyle: { borderColor: background } }
      },
      // 桑基的连线用库默认的源到目标渐变并压低不透明度：实色带在深色下太抢眼
      sankey: { label: { color: foreground }, lineStyle: { color: 'gradient', opacity: 0.35 }, itemStyle: { borderColor: background } },
      graph: { lineStyle: { color: muted }, itemStyle: { borderColor: background } }
    }
  }
  function register() { echarts.registerTheme('cogent', theme()) }
  register()
  window.addEventListener('cogent:themechange', register)

  // ———— 页面入口：图表随主题重建、随容器变宽重绘 ————
  // 重建会换一个实例，所以返回的是转发到当前实例的句柄：页面照常调用 setOption、dispatchAction、resize。
  var FORWARDED = ['setOption', 'getOption', 'resize', 'dispatchAction', 'convertToPixel', 'convertFromPixel', 'containPixel', 'getDataURL',
    'getConnectedDataURL', 'appendData', 'clear', 'isDisposed', 'on', 'off', 'getZr', 'getDom', 'getWidth', 'getHeight']
  var INTERACTION = { legend: ['selected'], dataZoom: ['start', 'end'], visualMap: ['selected'], timeline: ['currentIndex'] }
  function interactionStateOf(chart) {
    var option = chart.getOption()
    var state = {}
    for (var type in INTERACTION) {
      var parts = (option[type] || []).map(function (item) {
        var part = {}
        for (var at = 0; at < INTERACTION[type].length; at += 1) if (item && item[INTERACTION[type][at]] !== undefined) part[INTERACTION[type][at]] = item[INTERACTION[type][at]]
        return part
      })
      // 同类组件要每个都带着状态才整体放回：按序号对应，缺了就对不上
      if (parts.length > 0 && parts.every(function (part) { return Object.keys(part).length > 0 })) state[type] = parts
    }
    return state
  }
  echarts.initCogent = function (el, build) {
    var chart, observer
    var draw = function (state) {
      if (chart) echarts.dispose(chart)
      chart = echarts.init(el, 'cogent')
      chart.setOption(typeof build === 'function' ? build() : build)
      if (state) chart.setOption(state)
    }
    var rebuild = function () { draw(interactionStateOf(chart)) }
    var api = {
      dispose: function () {
        window.removeEventListener('cogent:themechange', rebuild)
        if (observer) observer.disconnect()
        echarts.dispose(chart)
      }
    }
    for (var at = 0; at < FORWARDED.length; at += 1) {
      (function (name) { api[name] = function () { return chart[name].apply(chart, arguments) } })(FORWARDED[at])
    }
    window.addEventListener('cogent:themechange', rebuild)
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(function () { chart.resize() })
      observer.observe(el)
    }
    draw()
    return api
  }
})()
