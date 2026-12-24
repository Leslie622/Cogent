/** 验证透明画布下的实际文字虚化；计算样式正确不代表 Windows Acrylic 的像素正确。 */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { createServer } from 'vite'
import electron from 'electron'

const directory = resolve('tmp/dialog-backdrop-electron')
mkdirSync(directory, { recursive: true })
const server = await createServer({ configFile: 'tests/browser-harness.config.ts', server: { host: '127.0.0.1', port: 0, hmr: false } })
let child
try {
  await server.listen()
  const url = server.resolvedUrls.local[0] + 'tests/browser/components/ui/dialog-backdrop.browser.html'
  const driver = join(directory, 'driver.cjs')
  writeFileSync(driver, `
const { app, BrowserWindow } = require('electron');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
app.commandLine.appendSwitch('force-device-scale-factor', '1');
if (process.platform === 'win32') app.commandLine.appendSwitch('disable-gpu-rasterization');
const delay = ms => new Promise(done => setTimeout(done, ms));
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const timeout = setTimeout(() => { console.error('遮罩验收超时'); app.exit(1); }, 60000);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1000, height: 700, useContentSize: true, frame: false,
    ...(process.platform === 'win32' ? { backgroundMaterial: 'acrylic' } : {}), webPreferences: { backgroundThrottling: false } });
  win.showInactive();
  const wc = win.webContents;
  const evaluate = (fn, ...args) => wc.executeJavaScript('(' + fn.toString() + ')(' + args.map(JSON.stringify).join(',') + ')', true);
  await wc.loadURL(${JSON.stringify(url)});
  await evaluate(async () => { while (!window.dialogBackdropHarness) await new Promise(done => setTimeout(done, 20)); await document.fonts.ready; });
  const body = () => evaluate(() => getComputedStyle(document.body).backgroundColor);
  const setMode = async (kind, nested = false) => { await evaluate((kind, nested) => window.dialogBackdropHarness.setMode({kind, nested}), kind, nested); await delay(250); };
  const closeWithSamples = () => evaluate(async () => {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', {willReadFrequently: true});
    const samples = []; const start = performance.now();
    window.dialogBackdropHarness.setMode({kind: 'closed', nested: false});
    while (performance.now() - start < 350) {
      await new Promise(requestAnimationFrame);
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = getComputedStyle(document.body).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      const filter = getComputedStyle(document.querySelector('.shell-panes')).filter;
      samples.push({ alpha: context.getImageData(0, 0, 1, 1).data[3] / 255,
        blur: filter === 'none' ? 0 : Number.parseFloat(filter.slice(5)),
        overlays: document.querySelectorAll('[data-slot$="-overlay"]:not([hidden])').length });
    }
    return samples;
  });
  // 文字区横向相邻像素的亮度差：高斯模糊后应只剩缓慢变化的色块。
  const energy = image => {
    const crop = image.crop({x: 20, y: 80, width: 250, height: 320});
    const pixels = crop.toBitmap(); let sum = 0;
    for (let y = 0; y < 320; y++) for (let x = 1; x < 250; x++) {
      const i = (y * 250 + x) * 4;
      for (let c = 0; c < 3; c++) sum += Math.abs(pixels[i+c] - pixels[i-4+c]);
    }
    return sum / (320 * 249 * 3);
  };
  const results = [];
  // 采样头部/侧栏的空白区域。普通窗口截图可能已合成系统材质，必须检查实际RGB而非假定保留alpha。
  const chromePixels = image => {
    const regions = [{x:600,y:16,width:200,height:16}, {x:100,y:450,width:120,height:32}];
    return regions.map(region => {
      const pixels = image.crop(region).toBitmap(); const sum = [0,0,0];
      for (let i=0;i<pixels.length;i+=4) for(let channel=0;channel<3;channel++) sum[channel] += pixels[i+channel];
      return sum.map(value => value / (pixels.length / 4));
    });
  };
  for (const acrylic of [true, false]) {
    await evaluate(acrylic => { document.documentElement.toggleAttribute('data-backdrop', acrylic); document.documentElement.classList.toggle('dark', !acrylic); }, acrylic);
    await setMode('closed');
    const closedBody = await body();
    const baselineImage = await wc.capturePage();
    const baseline = energy(baselineImage);
    const chromeBefore = chromePixels(baselineImage);
    assert(baseline > 0.5, '基线没有可读的高频文字');
    if (acrylic) assert(closedBody === 'rgba(0, 0, 0, 0)', 'Acrylic 基线必须是透明 body');
    for (const kind of ['dialog', 'alert']) {
      await setMode(kind);
      assert(await body() === closedBody, '弹窗改变了整窗底板');
      if (acrylic) assert(await evaluate(() => getComputedStyle(document.querySelector('[data-slot$="-overlay"]')).backdropFilter) === 'none', '最外层遮罩仍在二次采样透明画布');
      const image = await wc.capturePage();
      const ratio = energy(image) / baseline;
      writeFileSync(join(${JSON.stringify(directory)}, kind + '-' + acrylic + '.png'), image.toPNG());
      assert(ratio < 0.15, kind + ' 背景文字未充分虚化：' + ratio);
      // 反例只关掉源内容模糊：确认测试确实能识别透字。
      if (acrylic && process.platform === 'win32') {
        await evaluate(() => { document.querySelector('.shell-panes').style.filter = 'none'; });
        await delay(100);
        const brokenRatio = energy(await wc.capturePage()) / baseline;
        assert(brokenRatio >= 0.15, '透明底板反例未复现原故障：' + brokenRatio);
        await evaluate(() => { document.querySelector('.shell-panes').style.removeProperty('filter'); });
        await delay(250);
      }
      results.push({acrylic, kind, ratio});
      if (acrylic) {
        const close = closeWithSamples(); const pixels = [];
        for (let frame=0;frame<16;frame++) {
          const image = await wc.capturePage(); pixels.push(chromePixels(image));
          if ([0,4,8,15].includes(frame)) writeFileSync(join(${JSON.stringify(directory)}, kind + '-close-' + frame + '.png'), image.toPNG());
          await delay(16);
        }
        const samples = await close;
        assert(samples.every(sample => sample.alpha === 0), '关闭时整窗底板不再透明');
        assert(samples.some(sample => sample.blur > 0 && sample.blur < 16), '关闭时源内容模糊没有过渡');
        assert(samples.every((sample, index) => index === 0 || sample.blur <= samples[index - 1].blur), '关闭时源内容模糊反跳');
        writeFileSync(join(${JSON.stringify(directory)}, kind + '-close.json'), JSON.stringify(samples, null, 2));
        const chromeOpen = chromePixels(image);
        writeFileSync(join(${JSON.stringify(directory)}, kind + '-close-pixels.json'), JSON.stringify({chromeBefore,chromeOpen,pixels}, null, 2));
        assert(pixels.every(frame => frame.every((region, index) => region.every((color, channel) => color >= Math.min(chromeBefore[index][channel], chromeOpen[index][channel])-3 && color <= Math.max(chromeBefore[index][channel], chromeOpen[index][channel])+3))), '关闭时头部或侧栏位图亮度越过起止范围');
        assert(pixels.every((frame, index) => index === 0 || frame.every((region, regionIndex) => region.every((color, channel) => Math.abs(color-pixels[index-1][regionIndex][channel]) < 25))), '关闭时头部或侧栏位图出现单帧跳色');
      } else await setMode('closed');
      assert(await body() === closedBody, '最后一层关闭后未恢复原底板');
    }
    await setMode('dialog', true);
    assert(await evaluate(() => document.querySelectorAll('[data-slot="dialog-overlay"]:not([hidden])').length) === 2, '嵌套遮罩未显示');
    if (acrylic) assert(await evaluate(() => [...document.querySelectorAll('[data-slot="dialog-overlay"]:not([hidden])')].some(node => getComputedStyle(node).backdropFilter === 'blur(16px)')), '内层遮罩没有保留父弹窗模糊');
    await setMode('dialog');
    assert(await body() === closedBody, '嵌套弹窗改变了整窗底板');
    if (acrylic) assert(await evaluate(() => getComputedStyle(document.querySelector('.shell-panes')).filter) === 'blur(12px)', '关闭内层弹窗提前撤掉源内容模糊');
    await setMode('closed');
    assert(await body() === closedBody, '嵌套关闭后未恢复原底板');
  }
  console.log(JSON.stringify({ electron: process.versions.electron, chromium: process.versions.chrome, results }, null, 2));
  clearTimeout(timeout); win.destroy(); app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
`)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(electron, [driver], { env, windowsHide: true, stdio: 'inherit' })
  process.exitCode = await new Promise((done, reject) => { child.once('exit', code => done(code ?? 1)); child.once('error', reject) })
} finally {
  if (child && child.exitCode === null) child.kill()
  await server.close()
}
