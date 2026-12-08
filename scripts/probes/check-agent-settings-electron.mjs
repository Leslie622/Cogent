/** 独立 profile + 隐藏 Electron 验证子智能体设置实际布局；内存夹具，不启动产品 dev 或连接用户 Host。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { build } from 'vite'
import electron from 'electron'

const temporaryRoot = resolve(tmpdir())
const directory = mkdtempSync(join(temporaryRoot, 'cogent-agent-settings-'))
const output = resolve('tmp/agent-settings')
mkdirSync(output, { recursive: true })
let child
try {
  await build({ configFile: 'tests/browser-harness.config.ts', base: './', logLevel: 'warn', build: {
    outDir: join(directory, 'site'), emptyOutDir: true, copyPublicDir: false,
    rollupOptions: { input: resolve('tests/browser/settings/agents.browser.html') }
  } })
  const page = join(directory, 'site/tests/browser/settings/agents.browser.html')
  const driver = join(directory, 'driver.cjs')
  writeFileSync(driver, `
const {app,BrowserWindow}=require('electron');
const {writeFileSync}=require('node:fs');
const {join}=require('node:path');
app.setPath('userData',${JSON.stringify(join(directory, 'profile'))});
setTimeout(()=>{console.error('子智能体设置验收超时');app.exit(1)},180000);
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:960,height:1000,useContentSize:true,webPreferences:{offscreen:true,backgroundThrottling:false}});
 win.webContents.setFrameRate(60);
 win.webContents.on('console-message',details=>{if(details.level==='error')console.error(details.message)});
 await win.loadFile(${JSON.stringify(page)});
 for(let i=0;i<600&&!(await win.webContents.executeJavaScript('!!window.agentSettingsHarness'));i++)await new Promise(resolve=>setTimeout(resolve,50));
 const cases=[];
 const shot=async name=>writeFileSync(join(${JSON.stringify(output)},name+'.png'),(await win.webContents.capturePage()).toPNG());
 for(const width of [960,640,400])for(const dark of [false,true])for(const mixed of [false,true]){
   win.setContentSize(width,1000);
   win.setBackgroundColor(dark?'#171717':'#ffffff');
   const theme=dark?'dark':'light';
   // 列表与行内模型菜单：窗口随内容高度撑开，菜单跟着触发钮一同入镜
   const result=await win.webContents.executeJavaScript('window.agentSettingsHarness.show('+dark+','+mixed+')');
   cases.push({mode:'list',dark,mixed,...result});
   if(result.height>1000)win.setContentSize(width,result.height);
   await new Promise(resolve=>setTimeout(resolve,100));
   await shot('list-'+theme+'-'+width+'-'+(mixed?'mixed':'builtin'));
   cases.push({mode:'row-menu',dark,mixed,...await win.webContents.executeJavaScript('window.agentSettingsHarness.modelMenu("row",true)')});
   await shot('row-menu-'+theme+'-'+width+'-'+(mixed?'mixed':'builtin'));
   // 表单与表单里的模型菜单：重挂一次收掉上一场景的浮层
   win.setContentSize(width,1000);
   await win.webContents.executeJavaScript('window.agentSettingsHarness.show('+dark+','+mixed+',1)');
   const editor=await win.webContents.executeJavaScript('window.agentSettingsHarness.editor('+mixed+')');
   cases.push({mode:mixed?'edit':'new',dark,mixed,...editor});
   if(editor.height>1000)win.setContentSize(width,editor.height);
   await new Promise(resolve=>setTimeout(resolve,100));
   await shot('editor-'+theme+'-'+width+'-'+(mixed?'edit':'new'));
   cases.push({mode:'editor-menu',dark,mixed,...await win.webContents.executeJavaScript('window.agentSettingsHarness.modelMenu("form",true)')});
   await shot('editor-menu-'+theme+'-'+width+'-'+(mixed?'edit':'new'));
 }
 win.setContentSize(640,1000);
 await win.webContents.executeJavaScript('window.agentSettingsHarness.show(false,false)');
 cases.push({mode:'limits',...await win.webContents.executeJavaScript('window.agentSettingsHarness.limits()')});
 // 项目作用域的编辑器：顶栏标明存到哪个项目（长项目名），窄窗下截断而不挤压「返回列表」
 let nonce=2;
 for(const width of [960,400])for(const dark of [false,true])for(const target of ['new','edit']){
  win.setContentSize(width,1000);
  win.setBackgroundColor(dark?'#171717':'#ffffff');
  const theme=dark?'dark':'light';
  await win.webContents.executeJavaScript('window.agentSettingsHarness.show('+dark+',true,'+(nonce++)+')');
  const result=await win.webContents.executeJavaScript('window.agentSettingsHarness.project("'+target+'")');
  cases.push({mode:'project-'+target,dark,width,...result});
  if(result.height>1000)win.setContentSize(width,result.height);
  await new Promise(resolve=>setTimeout(resolve,100));
  await shot('project-'+target+'-'+theme+'-'+width);
 }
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
  if (dirname(directory) !== temporaryRoot || !basename(directory).startsWith('cogent-agent-settings-')) throw new Error('拒绝清理意外的验收目录')
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
