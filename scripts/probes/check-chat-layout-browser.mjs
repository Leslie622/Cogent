/** 离屏 Electron 验证真实聊天布局、工作行裁切与输入卡毛玻璃的像素采样，独立服务和临时 profile 随进程关闭。
 *  用离屏而不是普通隐藏窗口：隐藏窗口会把 rAF 降到约 1fps 且不推进过渡，两帧要等两秒，
 *  观察者链路走不完，像素也不是真实绘制（同 check-sidebar-animation-browser）。 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createServer } from 'vite'
import electron from 'electron'

const directory = mkdtempSync(join(tmpdir(), 'cogent-chat-layout-'))
// 像素采样期间不能让工作区其他编辑热替换采样中的样式。
const vite = await createServer({ configFile: 'tests/browser-harness.config.ts', server: { host: '127.0.0.1', port: 5195, strictPort: true, hmr: false } })
let child
try {
  await vite.listen()
  const driver = join(directory, 'driver.cjs')
  writeFileSync(driver, `
const {app,BrowserWindow}=require('electron');
app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
// 与产品 main 的 Windows 绘制路径一致；显示缩放固定为 1，几何与像素阈值在各机器上同一口径。
app.commandLine.appendSwitch('force-device-scale-factor','1');
if(process.platform==='win32')app.commandLine.appendSwitch('disable-gpu-rasterization');
setTimeout(()=>{console.error('聊天布局驱动超时');app.exit(1)},150000);
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:1400,height:1100,useContentSize:true,webPreferences:{offscreen:true,backgroundThrottling:false}});
 win.webContents.setFrameRate(60);
 win.webContents.on('did-fail-load',(_event,code,message)=>console.error('聊天布局验收页加载失败',code,message));
 win.webContents.on('render-process-gone',(_event,details)=>console.error('聊天布局验收渲染进程退出',details));
 win.webContents.on('console-message',details=>{if(details.level==='error')console.error(details.message)});
 await win.loadURL('http://127.0.0.1:5195/tests/browser/home/chat-layout.browser.html?pixels');
 // 采样区（页面给的 CSS 像素矩形）的横向亮度梯度：模糊生效时文字被摊开，梯度很小；视口挂了
 // 遮罩时 backdrop-filter 采不到后面的内容，文字清晰，梯度很大。页面读不到合成后的像素，
 // 只能由这里截图。位图按设备像素存，换算用页面报来的显示缩放。
 const edge=(rect)=>win.webContents.capturePage().then((image)=>{
  const buf=image.toBitmap(),w=Math.round(rect.cssWidth*rect.scale),k=rect.scale;
  const x0=Math.round(rect.left*k),x1=Math.round(rect.right*k),y0=Math.round(rect.top*k),y1=Math.round(rect.bottom*k);
  const luma=(x,y)=>{const i=(y*w+x)*4;return 0.114*buf[i]+0.587*buf[i+1]+0.299*buf[i+2]};
  let max=0,sum=0;
  for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){const d=Math.abs(luma(x,y)-luma(x+1,y));if(d>max)max=d;sum+=d}
  return {max:+max.toFixed(1),mean:+(sum/((y1-y0)*(x1-x0))).toFixed(2)};
 });
 let result=null,sampled=false;
 const started=Date.now();
 while(!result){
  await sleep(50);
  if(Date.now()-started>120000){
   result={passed:false,error:'聊天布局验收超时：'+await win.webContents.executeJavaScript('document.documentElement.dataset.chatLayoutStage')};
   break;
  }
  // 页面在主流程里等这次采样：一帧按设置的模糊，一帧关掉 backdrop-filter 作对照。
  if(!sampled){
   const rect=await win.webContents.executeJavaScript('(()=>{const r=window.chatLayoutGlassRect;window.chatLayoutGlassRect=undefined;return r??null})()');
   if(rect){
    sampled=true;
    await sleep(300);
    const blurred=await edge(rect);
    await win.webContents.executeJavaScript("(()=>{const s=document.createElement('style');s.id='glass-control';s.textContent='[data-slot=input-group][data-variant=composer]{backdrop-filter:none!important}';document.head.append(s)})()");
    await sleep(200);
    const unfiltered=await edge(rect);
    await win.webContents.executeJavaScript("document.getElementById('glass-control').remove();window.chatLayoutGlassDone("+JSON.stringify({blurred,unfiltered})+")");
   }
  }
  result=await win.webContents.executeJavaScript('window.chatLayoutResult??null');
 }
 console.log(JSON.stringify({electron:process.versions.electron,chromium:process.versions.chrome,...result},null,2));
 app.exit(result.passed?0:1);
}).catch(error=>{console.error(error);app.exit(1)});
`)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(electron, [driver], { stdio: 'inherit', windowsHide: true, env })
  process.exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)) })
} finally {
  if (child && child.exitCode === null) child.kill()
  await vite.close()
  // directory 是本轮系统临时目录下的独立 profile，清理不触及用户会话。
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
