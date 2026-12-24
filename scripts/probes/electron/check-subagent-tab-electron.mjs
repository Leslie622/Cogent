/** 独立 profile + 隐藏 Electron 验证子会话过程页的实际布局（正文列宽随面板、不横向溢出、直播到达 DOM、明暗两主题）；内存夹具，不启动产品 dev 或连接用户 Host。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { build } from 'vite'
import electron from 'electron'

const temporaryRoot = resolve(tmpdir())
const directory = mkdtempSync(join(temporaryRoot, 'cogent-subagent-tab-'))
const output = resolve('tmp/subagent-tab')
mkdirSync(output, { recursive: true })
let child
try {
  await build({ configFile: 'tests/browser-harness.config.ts', base: './', logLevel: 'warn', build: {
    outDir: join(directory, 'site'), emptyOutDir: true, copyPublicDir: false,
    rollupOptions: { input: resolve('tests/browser/workspace/subagent-tab.browser.html') }
  } })
  const page = join(directory, 'site/tests/browser/workspace/subagent-tab.browser.html')
  const driver = join(directory, 'driver.cjs')
  writeFileSync(driver, `
const {app,BrowserWindow}=require('electron');
const {writeFileSync}=require('node:fs');
const {join}=require('node:path');
app.setPath('userData',${JSON.stringify(join(directory, 'profile'))});
setTimeout(()=>{console.error('子会话过程页验收超时');app.exit(1)},240000);
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:1100,height:760,useContentSize:true,webPreferences:{offscreen:true,backgroundThrottling:false}});
 win.webContents.setFrameRate(60);
 win.webContents.on('console-message',details=>{if(details.level==='error')console.error(details.message)});
 await win.loadFile(${JSON.stringify(page)});
 for(let i=0;i<600&&!(await win.webContents.executeJavaScript('!!window.subagentTabHarness'));i++)await new Promise(resolve=>setTimeout(resolve,50));
 const cases=[];
 const shot=async name=>writeFileSync(join(${JSON.stringify(output)},name+'.png'),(await win.webContents.capturePage()).toPNG());
 // 分栏窄/中与占满三档 × 明暗：直播中（中途点开）、终态、失败、回查种子四种相位，夹具页内逐项断言并返回几何
 for(const width of [480,720,1100])for(const dark of [false,true]){
   win.setContentSize(width,760);
   win.setBackgroundColor(dark?'#171717':'#ffffff');
   const theme=dark?'dark':'light';
   for(const phase of ['live','done','failed','seeded']){
     const result=await win.webContents.executeJavaScript('window.subagentTabHarness.show('+width+',760,'+dark+',"'+phase+'")');
     cases.push({phase,theme,...result});
     await shot(phase+'-'+theme+'-'+width);
   }
   // 终态回顶：页头与首轮的工具行（带文件引用）入镜
   await win.webContents.executeJavaScript('window.subagentTabHarness.show('+width+',760,'+dark+',"done",true)');
   await shot('done-'+theme+'-'+width+'-top');
   // 直播继续：工具卡收口后正文逐句到达；吐到一半与吐完各留一张
   await win.webContents.executeJavaScript('window.subagentTabHarness.show('+width+',760,'+dark+',"live")');
   const streaming=win.webContents.executeJavaScript('window.subagentTabHarness.stream()');
   await new Promise(resolve=>setTimeout(resolve,420));
   await shot('live-'+theme+'-'+width+'-streaming');
   cases.push({phase:'streamed',theme,...await streaming});
   await shot('live-'+theme+'-'+width+'-streamed');
 }
 for(const item of cases)console.log([item.phase,item.theme,item.width,'列 '+item.column,'视口 '+item.viewport,'脸谱 '+item.face,item.stop?'停止钮':'',item.headerClipped?'页头截断 '+item.headerClipped+'px':'',item.before!==undefined?('字数 '+item.before+'→'+item.after):''].join(' | '));
 const report={passed:true,electron:process.versions.electron,chromium:process.versions.chrome,cases};
 writeFileSync(join(${JSON.stringify(output)},'verification.json'),JSON.stringify(report,null,2));
 console.log(JSON.stringify({passed:true,cases:cases.length,output:${JSON.stringify(output)}}));
 app.exit(0);
}).catch(error=>{console.error(error);app.exit(1)});
`)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(electron, [driver], { stdio: 'inherit', windowsHide: true, env })
  process.exitCode = await new Promise((resolveExit, reject) => { child.once('error', reject); child.once('exit', code => resolveExit(code ?? 1)) })
} finally {
  if (child && child.exitCode === null) child.kill()
  if (dirname(directory) !== temporaryRoot || !basename(directory).startsWith('cogent-subagent-tab-')) throw new Error('拒绝清理意外的验收目录')
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
