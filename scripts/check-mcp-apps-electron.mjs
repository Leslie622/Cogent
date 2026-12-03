/** Electron 40 真壳：官方 App/AppBridge、双 iframe、资源读取、页面工具与 CSP；不启动开发服务器。 */
import { build } from 'esbuild'
import { writeFile, mkdir } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { spawn } from 'node:child_process'
import electron from 'electron'
const root = resolve('tmp/mcp-apps-electron')
await mkdir(root, { recursive: true })
const appSource = `import {App} from '@modelcontextprotocol/ext-apps/app-with-deps';
const app=new App({name:'Standard fixture without plugin manifest',version:'1'},{tools:{}});
let last='',asset='',blocked=false;
app.ontoolresult=r=>{last=r.content?.[0]?.text??'';document.querySelector('#result').textContent=last};
app.onlisttools=async()=>({tools:[{name:'snapshot',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}}]});
app.oncalltool=async()=>({content:[{type:'text',text:JSON.stringify({last,asset,blocked,innerCsp:document.head.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content,base:document.baseURI,node:typeof globalThis.require,preload:typeof globalThis.cogentHost})}]});
void app.connect().then(async()=>{
 asset=await(await fetch(new URL('asset.txt',document.baseURI))).text();
 try{await fetch('https://example.com/not-allowed')}catch{blocked=true}
 const result=await app.callServerTool({name:'echo',arguments:{message:'standard'}});
 await app.updateModelContext({content:[{type:'text',text:asset}],structuredContent:{anchor:'page-1'}});
 await app.sendMessage({role:'user',content:[{type:'text',text:'ordinary user message'}]});
 document.querySelector('#ready').textContent=result.content[0].text;
}).catch(e=>{document.querySelector('#ready').textContent='error:'+e.message});`
const appBundle = await build({ stdin: { contents: appSource, resolveDir: process.cwd() }, bundle: true, write: false, platform: 'browser', format: 'iife', minify: true })
const appHtml = `<!-- <head> adversarial comment --><html><head><meta charset="utf-8"></head><body><h2>MCP Apps 标准应用</h2><p id="ready">starting</p><p id="result"></p><script>${appBundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script></body></html>`
const hostSource = `import {AppBridge,PostMessageTransport} from '@modelcontextprotocol/ext-apps/app-bridge';
window.testState={initialized:false,context:null,message:null,error:null};
const iframe=document.querySelector('iframe');
iframe.onload=async()=>{
 const bridge=new AppBridge(null,{name:'Cogent test',version:'1'},{serverTools:{},serverResources:{},updateModelContext:{},message:{text:{}}});
 window.testBridge=bridge;
 bridge.oncalltool=async p=>({content:[{type:'text',text:p.name+':'+p.arguments.message}]});
 bridge.onupdatemodelcontext=async p=>{window.testState.context=p;return {}};
 bridge.onmessage=async p=>{window.testState.message=p;return {}};
 bridge.oninitialized=()=>{window.testState.initialized=true};
 try{await bridge.connect(new PostMessageTransport(iframe.contentWindow,iframe.contentWindow));iframe.contentWindow.postMessage({type:'cogent-mcp-start'},'*')}catch(e){window.testState.error=e.message}
};`
const hostBundle = await build({ stdin: { contents: hostSource, resolveDir: process.cwd() }, bundle: true, write: false, platform: 'browser', format: 'iife', minify: true })
await writeFile(join(root, 'host.js'), hostBundle.outputFiles[0].text)
const harness = `import {app,BrowserWindow} from 'electron';import {writeFileSync} from 'node:fs';import {join} from 'node:path';import {pathToFileURL} from 'node:url';import {McpAppsSandbox} from ${JSON.stringify(resolve('src/electron/main/sandbox-protocol.ts'))};
app.setPath('userData',${JSON.stringify(join(root, 'user-data'))});app.disableHardwareAcceleration();McpAppsSandbox.registerScheme();
void app.whenReady().then(async()=>{
const sandbox=new McpAppsSandbox(async p=>({contents:[{uri:p.uri,mimeType:'text/plain',text:'external resource through ui://'}]}));sandbox.install();
const sandboxUrl=sandbox.register({instanceId:'fixture-instance',windowId:1,docGen:1,generation:1,sandboxId:'abc12345',token:'private-main-token',serverName:'standard',resourceUri:'ui://standard/subdir/panel.html',sessionId:'fixture-session',protocolVersion:'2026-01-26',hostCapabilities:{experimental:{}},html:${JSON.stringify(appHtml)}});
const host=${JSON.stringify(root)};writeFileSync(join(host,'host.html'),'<html><body style="margin:0;font:14px system-ui"><iframe sandbox="allow-scripts allow-same-origin" allow="" style="border:0;width:100%;height:700px" src="'+sandboxUrl+'"></iframe><script src="host.js"></script></body></html>');
const window=new BrowserWindow({show:false,width:1000,height:800,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});
window.webContents.on('console-message',(_e,_l,m)=>console.error('[browser]',m));
try{
 await window.loadURL(pathToFileURL(join(host,'host.html')).href);
 const deadline=Date.now()+15000;let state;
 while(Date.now()<deadline){state=await window.webContents.executeJavaScript('window.testState');if(state?.context&&state?.message)break;await new Promise(r=>setTimeout(r,100))}
 if(!state?.initialized||!state?.context||!state?.message)throw new Error('握手/上下文/普通消息未完成：'+JSON.stringify(state));
 const tools=await window.webContents.executeJavaScript('window.testBridge.listTools({})');
 await window.webContents.executeJavaScript('window.testBridge.sendToolInput({arguments:{}})');
 await window.webContents.executeJavaScript('window.testBridge.sendToolResult({content:[{type:"text",text:"host-result"}]})');
 const response=await window.webContents.executeJavaScript('window.testBridge.callTool({name:"snapshot",arguments:{}})');
 const snapshot=JSON.parse(response.content[0].text);
 if(snapshot.last!=='host-result'||!snapshot.blocked||!snapshot.innerCsp?.includes("frame-src 'none'")||!snapshot.base?.includes('/ui/')||snapshot.node!=='undefined'||snapshot.preload!=='undefined'||snapshot.asset!=='external resource through ui://')throw new Error('沙箱合同失败：'+JSON.stringify(snapshot));
 writeFileSync(join(host,'screenshot.png'),(await window.webContents.capturePage()).toPNG());
 writeFileSync(join(host,'report.json'),JSON.stringify({electron:process.versions.electron,state,tools,snapshot},null,2));
 console.log('MCP_APPS_ELECTRON_OK '+JSON.stringify(snapshot));window.destroy();sandbox.dispose();app.quit();
}catch(error){console.error(error);window.destroy();app.exit(1)}
}).catch(error=>{console.error(error);app.exit(1)});
`
await build({ stdin: { contents: harness, resolveDir: process.cwd() }, outfile: join(root, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', external: ['electron'], target: 'node22' })
const electronEnv = { ...process.env }
delete electronEnv.ELECTRON_RUN_AS_NODE
const child = spawn(electron, [join(root, 'main.mjs')], { windowsHide: true, stdio: 'inherit', env: electronEnv })
const timer = setTimeout(() => { child.kill(); process.exitCode = 1 }, 30_000)
child.on('exit', code => { clearTimeout(timer); process.exitCode = code ?? 1 })
