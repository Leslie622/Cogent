/** 用独立 profile、隐藏 Electron 验证能力设置的明暗/窄窗/空态，不启动产品 dev 进程。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { build } from 'vite'
import electron from 'electron'

const temporaryRoot = resolve(tmpdir())
const directory = mkdtempSync(join(temporaryRoot, 'cogent-capabilities-'))
const output = resolve('tmp/capability-settings')
const skillOnly = process.argv.includes('--skill-dialog')
mkdirSync(output, { recursive: true })
let child
try {
  await build({ configFile: 'tests/browser-harness.config.ts', base: './', logLevel: 'warn', build: {
    outDir: join(directory, 'site'), emptyOutDir: true, copyPublicDir: false,
    rollupOptions: { input: resolve('tests/renderer/features/settings/capabilities.browser.html') }
  } })
  const page = join(directory, 'site/tests/renderer/features/settings/capabilities.browser.html')
  const driver = join(directory, 'driver.cjs')
  writeFileSync(driver, `
const {app,BrowserWindow}=require('electron');
const {writeFileSync}=require('node:fs');
const {join}=require('node:path');
app.setPath('userData',${JSON.stringify(join(directory, 'profile'))});
setTimeout(()=>{console.error('能力设置验收超时');app.exit(1)},120000);
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:960,height:1400,useContentSize:true,webPreferences:{offscreen:true,backgroundThrottling:false}});
 win.webContents.setFrameRate(60);
 win.webContents.on('console-message',details=>{if(details.level==='error')console.error(details.message)});
 await win.loadFile(${JSON.stringify(page)});
 console.log('能力设置验收页已加载，开始列表与详情矩阵');
 for(let i=0;i<600&&!(await win.webContents.executeJavaScript('!!window.capabilityHarness'));i++)await new Promise(resolve=>setTimeout(resolve,50));
 const rows=[],details=[],hovers=[],parameters=[],skills=[];
 if(!${JSON.stringify(skillOnly)}){
 for(const width of [960,400])for(const dark of [false,true])for(const installed of [false,true])for(const page of ['plugins','mcp','skills']){
   win.setContentSize(width,1400);
   win.setBackgroundColor(dark?'#171717':'#ffffff');
   const result=await win.webContents.executeJavaScript('window.capabilityHarness.show('+JSON.stringify(page)+','+dark+','+installed+')');
   rows.push(result);
   if(result.height>1400)win.setContentSize(width,result.height);
   await new Promise(resolve=>setTimeout(resolve,100));
   writeFileSync(join(${JSON.stringify(output)},page+'-'+(dark?'dark':'light')+'-'+width+'-'+(installed?'mixed':'builtin')+'.png'),(await win.webContents.capturePage()).toPNG());
 }
 for(const width of [960,400])for(const dark of [false,true])for(const page of ['plugins','mcp']){
   win.setContentSize(width,1400);
   await win.webContents.executeJavaScript('window.capabilityHarness.show('+JSON.stringify(page)+','+dark+',false)');
   win.webContents.sendInputEvent({type:'mouseMove',x:0,y:0});
   await new Promise(resolve=>setTimeout(resolve,200));
   const target=await win.webContents.executeJavaScript('window.capabilityHarness.hoverTarget()');
   win.webContents.sendInputEvent({type:'mouseMove',x:target.x,y:target.y});
   await new Promise(resolve=>setTimeout(resolve,200));
   const after=await win.webContents.executeJavaScript('window.capabilityHarness.hoverColor()');
   if(after===target.before||target.height<31)throw new Error(page+' 悬停反馈或按钮高度异常');
   hovers.push({page,width,dark,before:target.before,after,height:target.height});
   const result=await win.webContents.executeJavaScript('window.capabilityHarness.disclosure('+JSON.stringify(page)+')');
   details.push({...result,width,dark});
   await win.webContents.executeJavaScript('window.scrollTo(0,0)');
   writeFileSync(join(${JSON.stringify(output)},page+'-details-'+(dark?'dark':'light')+'-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
   if(page==='mcp'){
     parameters.push({...await win.webContents.executeJavaScript('window.capabilityHarness.parameters()'),width,dark});
     await new Promise(resolve=>setTimeout(resolve,150));
     writeFileSync(join(${JSON.stringify(output)},'mcp-parameters-'+(dark?'dark':'light')+'-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
   }
 }
 }
 if(${JSON.stringify(skillOnly)})for(const [width,height] of [[960,730],[400,600]])for(const dark of [false,true])for(const mode of ['view','edit']){
   win.setContentSize(width,height);
   win.setBackgroundColor(dark?'#171717':'#ffffff');
   await win.webContents.executeJavaScript('window.capabilityHarness.show("skills",'+dark+',true)');
   skills.push({...await win.webContents.executeJavaScript('window.capabilityHarness.skillDialog('+JSON.stringify(mode)+')'),width,height,dark});
   writeFileSync(join(${JSON.stringify(output)},'skill-dialog-'+mode+'-'+(dark?'dark':'light')+'-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
   await win.webContents.executeJavaScript('document.querySelector("[role=dialog] [data-slot=dialog-footer] button").click()');
   await new Promise(resolve=>setTimeout(resolve,150));
 }
 const report={passed:true,electron:process.versions.electron,chromium:process.versions.chrome,cases:rows,details,hovers,parameters,skills};
 writeFileSync(join(${JSON.stringify(output)},${JSON.stringify(skillOnly ? 'skill-dialog-verification.json' : 'verification.json')}),JSON.stringify(report,null,2));
 console.log(JSON.stringify({passed:true,cases:rows.length,details:details.length,hovers:hovers.length,parameters:parameters.length,skills:skills.length,output:${JSON.stringify(output)}}));
 app.exit(0);
}).catch(error=>{console.error(error);app.exit(1)});
`)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(electron, [driver], { stdio: 'inherit', windowsHide: true, env })
  process.exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)) })
} finally {
  if (child && child.exitCode === null) child.kill()
  // 仅删除本次 mkdtemp 创建的独立测试 profile。
  if (dirname(directory) !== temporaryRoot || !basename(directory).startsWith('cogent-capabilities-')) throw new Error('拒绝清理意外的验收目录')
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
