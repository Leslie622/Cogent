/** 四格式真 Electron UI：真实 worker 结构/像素 → 官方 AppBridge → 沙箱；校验定位、选区与截图。 */
import { build } from 'esbuild'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import electron from 'electron'
import { PDFDocument } from 'pdf-lib'
import { Document, Packer, Paragraph, Table, TableRow, TableCell } from 'docx'
import PptxGenJS from 'pptxgenjs'
import ExcelJS from 'exceljs'
const root = resolve('tmp/office-ui-review'); await mkdir(root, { recursive: true })
const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
const toolchainRoot = resolve('resources/runtime/toolchain', target)
const loCandidate = join(toolchainRoot, 'engines/libreoffice')
const fontsCandidate = join(toolchainRoot, 'fonts')
const typstCandidate = join(toolchainRoot, 'engines/typst', process.platform === 'win32' ? 'typst.exe' : 'typst')
if (!process.env.COGENT_LIBREOFFICE_ROOT && existsSync(join(loCandidate, 'program'))) process.env.COGENT_LIBREOFFICE_ROOT = loCandidate
if (!process.env.COGENT_OFFICE_FONTS_DIR && existsSync(fontsCandidate)) process.env.COGENT_OFFICE_FONTS_DIR = fontsCandidate
if (!process.env.COGENT_TYPST && existsSync(typstCandidate)) process.env.COGENT_TYPST = typstCandidate
const node = resolve('resources/runtime', target, 'bin', process.platform === 'win32' ? 'node.exe' : 'node')
async function job(input, op, extra = {}) {
  const outputDir = join(root, randomUUID()); await mkdir(outputDir)
  const child = spawn(node, [resolve('out/main/office-worker.js')], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
  let stdout = ''; child.stdout.on('data', bytes => { stdout += bytes; if (stdout.includes('\n')) child.kill() })
  return new Promise((done, reject) => { const timer = setTimeout(() => { child.kill(); reject(new Error('Office UI fixture timed out')) }, 60000); child.on('error', reject); child.on('close', () => { clearTimeout(timer); try { const frame = JSON.parse(stdout.trim()); if (!frame.ok) throw new Error(JSON.stringify(frame)); done(frame.result) } catch (error) { reject(error) } }); child.stdin.end(JSON.stringify({ id: randomUUID(), op, params: { input: { path: input }, outputDir, ...extra } }) + '\n') })
}
const pdf = await PDFDocument.create(); pdf.addPage().drawText('PDF precise quote', { x: 40, y: 700 }); await writeFile(join(root, 'sample.pdf'), await pdf.save())
await writeFile(join(root, 'sample.docx'), await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph({ text: '季度文档审阅', heading: 'Heading1' }), new Paragraph('Word precise quote · 中文段落'), new Table({ rows: [new TableRow({ children: [new TableCell({ children: [new Paragraph('项目')] }), new TableCell({ children: [new Paragraph('42')] })] })] })] }] })))
const deck = new PptxGenJS(); const slide = deck.addSlide(); slide.addText('Slide precise quote', { x: 1, y: 1, w: 7, h: 1, fontSize: 28 }); slide.addNotes('演讲者备注 Speaker notes'); await deck.writeFile({ fileName: join(root, 'sample.pptx') })
const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('Data'); sheet.addRows([['项目', '金额'], ['收入', { formula: '40+2', result: 42 }]]); await book.xlsx.writeFile(join(root, 'sample.xlsx'))
const fixtures = []
for (const [format, pkg] of [['pdf', 'pdf'], ['docx', 'documents'], ['pptx', 'presentations'], ['xlsx', 'spreadsheets']]) {
  const source = join(root, `sample.${format}`), modelResult = await job(source, 'convert', { targetFormat: 'model' }), rendered = await job(source, 'render', { options: { scale: 1 } })
  const model = JSON.parse(await readFile(modelResult.files[0].path, 'utf8')), id = randomUUID(), resources = {}
  const pages = []
  for (const [index, file] of rendered.files.filter(file => file.mime === 'image/png').entries()) { const uri = `ui://cogent-${format}/${id}/page/${index}.png`; resources[uri] = { uri, mimeType: 'image/png', blob: (await readFile(file.path)).toString('base64') }; pages.push({ uri, label: `第 ${index + 1} 页` }) }
  const structureUri = `ui://cogent-${format}/${id}/structure.json`; resources[structureUri] = { uri: structureUri, mimeType: 'application/json', text: JSON.stringify(model) }
  const block = model.blocks.find(block => block.text.includes('precise quote')) ?? model.blocks.find(block => block.text === '42')
  fixtures.push({ format, id, html: await readFile(resolve('resources/plugins', pkg, 'dist/ui/panel.html'), 'utf8'), state: { viewId: id, name: `sample.${format}`, version: 'review-v1', readOnly: true, pages, structureUri, textUri: '', warnings: [], revealSeq: 0 }, resources, anchor: block.anchor, quote: block.text.includes('precise quote') ? 'precise quote' : '42' })
}
await writeFile(join(root, 'fixtures.json'), JSON.stringify(fixtures))
const browserHost = `import {AppBridge,PostMessageTransport} from '@modelcontextprotocol/ext-apps/app-bridge';const f=window.fixture,iframe=document.querySelector('iframe');window.uiReport={};let started=false;iframe.onload=async()=>{if(started)return;started=true;const bridge=new AppBridge(null,{name:'Cogent office test',version:'1'},{serverTools:{},serverResources:{},updateModelContext:{}},{hostContext:{'com.cogent/active':true}});window.bridge=bridge;bridge.onreadresource=async({uri})=>{if(!f.resources[uri])throw Error('Unknown resource');return{contents:[f.resources[uri]]}};bridge.oncalltool=async({name,arguments:args})=>{window.uiReport.report=args;return {content:[]}};bridge.onupdatemodelcontext=async context=>{window.uiReport.context=context;return {}};bridge.oninitialized=async()=>{await bridge.sendToolInput({arguments:{}});await bridge.sendToolResult({content:[],structuredContent:f.state})};await bridge.connect(new PostMessageTransport(iframe.contentWindow,iframe.contentWindow));iframe.contentWindow.postMessage({type:'cogent-mcp-start'},'*')};`
const bundle = await build({ stdin: { contents: browserHost, resolveDir: process.cwd() }, bundle: true, write: false, platform: 'browser', format: 'iife' }); await writeFile(join(root, 'host.js'), bundle.outputFiles[0].text)
const selectGrid = `(()=>{const a=document.querySelector('td[data-row="1"][data-column="1"]'),b=document.querySelector('td[data-row="2"][data-column="2"]');a.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));b.dispatchEvent(new PointerEvent('pointerover',{bubbles:true}));document.dispatchEvent(new PointerEvent('pointerup'));})()`
const main = `import {app,BrowserWindow} from 'electron';import {readFileSync,writeFileSync} from 'node:fs';import {join} from 'node:path';import {pathToFileURL} from 'node:url';import {McpAppsSandbox} from ${JSON.stringify(resolve('src/electron/main/sandbox-protocol.ts'))};
const root=${JSON.stringify(root)},fixtures=JSON.parse(readFileSync(join(root,'fixtures.json')));app.setPath('userData',join(root,'user-data'));app.disableHardwareAcceleration();app.on('window-all-closed',()=>{});McpAppsSandbox.registerScheme();
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
void app.whenReady().then(async()=>{const sandbox=new McpAppsSandbox(async()=>({contents:[]}));sandbox.install();const reports=[];
try{for(const [i,f] of fixtures.entries()){
 const url=sandbox.register({instanceId:f.id,windowId:1,docGen:1,generation:1,sandboxId:'office'+i,token:'private',serverName:'office',resourceUri:'ui://cogent-'+f.format+'/panel.html',sessionId:'review',protocolVersion:'2026-01-26',hostCapabilities:{experimental:{}},html:f.html});
 writeFileSync(join(root,'fixture.js'),'window.fixture='+JSON.stringify(f));
 writeFileSync(join(root,'host.html'),'<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src * data: blob: cogent-sandbox:;style-src \\'self\\' \\'unsafe-inline\\';script-src \\'self\\' \\'unsafe-inline\\'"></head><body style="margin:0"><iframe sandbox="allow-scripts allow-same-origin" style="border:0;width:100%;height:100vh" src="'+url+'"></iframe><script src="fixture.js"></script><script src="host.js"></script></body></html>');
 const win=new BrowserWindow({show:false,width:1100,height:850,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});win.webContents.on('console-message',event=>{if(event.level==='error')console.error(event.message)});await win.loadURL(pathToFileURL(join(root,'host.html')).href);await win.webContents.executeJavaScript('document.querySelector("iframe").dispatchEvent(new Event("load"))');
 let frame;for(let n=0;n<150;n++){frame=win.webContents.mainFrame.framesInSubtree.find(frame=>frame.url==='about:srcdoc');if(frame&&await frame.executeJavaScript('!!document.querySelector("#document [data-anchor]")'))break;await delay(100)}
 if(!frame)throw Error('No office srcdoc');await win.webContents.executeJavaScript('window.bridge.sendToolResult('+JSON.stringify({content:[],structuredContent:{...f.state,anchor:f.anchor,quote:f.quote,reveal:true,revealSeq:1}})+')');
 let mark;for(let n=0;n<100;n++){mark=await frame.executeJavaScript('document.querySelector("mark")?.textContent');if(mark===f.quote)break;await delay(100)}if(mark!==f.quote){writeFileSync(join(root,'failure.png'),(await win.webContents.capturePage()).toPNG());throw Error(f.format+' exact quote not highlighted: '+mark+' '+JSON.stringify(await frame.executeJavaScript('({status:document.querySelector("#status")?.textContent,body:document.body.textContent.slice(0,600)})')))};
 if(f.format==='xlsx'){await frame.executeJavaScript(${JSON.stringify(selectGrid)})}
 await frame.executeJavaScript('document.querySelector("#quote").click()');let context;for(let n=0;n<50;n++){context=await win.webContents.executeJavaScript('window.uiReport.context');if(context)break;await delay(100)}
 if(!context?.structuredContent?.anchor)throw Error(f.format+' missing context anchor');
 const details=await frame.executeJavaScript('({textLayer:document.querySelectorAll(".text-item").length,grid:!!document.querySelector(".sheet-grid"),flow:!!document.querySelector(".document-flow"),thumbnails:document.querySelectorAll(".thumbnail").length,notes:document.querySelector("#notes").textContent})');
 if(f.format==='xlsx'&&context.structuredContent.anchor!=='Data!A1:B2')throw Error('Range selection failed');if(f.format==='docx'&&!details.flow)throw Error('Missing document structure');if(f.format==='pdf'&&!details.textLayer)throw Error('Missing PDF text layer');if(f.format==='pptx'&&(!details.thumbnails||!details.notes.includes('Speaker notes')))throw Error('Missing slides/notes');
 await frame.executeJavaScript('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))');writeFileSync(join(root,f.format+'.png'),(await win.webContents.capturePage()).toPNG());reports.push({format:f.format,quote:f.quote,context,details});win.destroy();sandbox.revoke(f.id);
}writeFileSync(join(root,'report.json'),JSON.stringify(reports,null,2));console.log('OFFICE_UI_ELECTRON_OK '+JSON.stringify(reports));app.quit()}catch(error){console.error(error);app.exit(1)}}).catch(error=>{console.error(error);app.exit(1)})
`
await build({ stdin: { contents: main, resolveDir: process.cwd() }, outfile: join(root, 'main.mjs'), platform: 'node', format: 'esm', bundle: true, external: ['electron'] })
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
const child = spawn(electron, [join(root, 'main.mjs')], { env, windowsHide: true, stdio: 'inherit' })
const timer = setTimeout(() => { child.kill(); process.exitCode = 1 }, 90_000)
child.on('exit', code => { clearTimeout(timer); process.exitCode = code ?? 1 })
