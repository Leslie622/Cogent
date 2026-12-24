// 子智能体脸谱的唯一生成源：输出状态叠加层 SVG 与交互预览，规格见素材目录 README。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const assetDir = fileURLToPath(new URL('../../resources/design-assets/agent-faces/', import.meta.url))
fs.mkdirSync(assetDir, { recursive: true })

// 画布 20×20，只画眼睛与结果徽标：机身（身份色圆角方块）由消费组件的 CSS 给，八色不必各存一份。
// 眼位在徽标状态下也不挪动——换状态时脸不跳。
const EYE = { centers: [6.6, 12.6], top: 4.6, width: 2.8, height: 5.8 }
const BADGE = { cx: 15.4, cy: 15.4, r: 4.3 }
const INK = { check: '#059669', alert: '#DC2626', stop: '#71717A' }

/** 坐标保留两位小数：浮点误差不进素材文件 */
const n = (value) => Math.round(value * 100) / 100

const capsule = (cx, opacity, tilt = 0) =>
  `<rect x="${n(cx - EYE.width / 2)}" y="${EYE.top}" width="${EYE.width}" height="${EYE.height}" rx="${EYE.width / 2}" fill-opacity="${opacity}"${tilt === 0 ? '' : ` transform="rotate(${tilt} ${cx} ${n(EYE.top + EYE.height / 2)})"`}/>`

/** 笑眼：平底半圆穹顶（拱门），与竖圆角眼同宽。 */
const arch = (cx) => {
  const x0 = cx - EYE.width / 2
  const x1 = cx + EYE.width / 2
  const spring = EYE.top + EYE.width / 2
  return `<path d="M${n(x0)} ${n(EYE.top + EYE.height)} V${n(spring)} A${EYE.width / 2} ${EYE.width / 2} 0 0 1 ${n(x1)} ${n(spring)} V${n(EYE.top + EYE.height)} Z"/>`
}

const badge = (mark) => `<circle cx="${BADGE.cx}" cy="${BADGE.cy}" r="${BADGE.r}" fill="${mark.fill}"/>${mark.glyph}`
const marks = {
  check: {
    fill: INK.check,
    glyph: `<path d="M12.9 15.5 14.7 17.3 18 13.9" fill="none" stroke="#FFFFFF" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`
  },
  alert: {
    fill: INK.alert,
    glyph: `<rect x="14.7" y="12.8" width="1.4" height="3.6" rx="0.7" fill="#FFFFFF"/><circle cx="15.4" cy="18" r="0.8" fill="#FFFFFF"/>`
  },
  stop: {
    fill: INK.stop,
    glyph: `<rect x="13.7" y="13.7" width="3.4" height="3.4" rx="0.7" fill="#FFFFFF"/>`
  }
}

// 运行中：双眼同步左右看 + 周期眨眼。闭眼用整组纵向缩放（圆角端被压成横线，正是闭眼的形状）。
const MOTION = `<style>
.look{animation:agent-face-look 3.2s ease-in-out infinite;transform-box:fill-box;transform-origin:center}
.lids{animation:agent-face-blink 4.6s ease-in-out infinite;transform-box:fill-box;transform-origin:center}
@keyframes agent-face-look{0%,100%{transform:translateX(0)}18%,40%{transform:translateX(1.3px)}62%,84%{transform:translateX(-1.3px)}}
@keyframes agent-face-blink{0%,88%,100%{transform:scaleY(1)}91%,94%{transform:scaleY(.12)}97%{transform:scaleY(1)}}
@media (prefers-reduced-motion:reduce){.look,.lids{animation:none}}
</style>`

const states = [
  { id: 'waiting', label: '等待', note: '排队等执行闸门，或等你裁决；眼睛半透明', eyes: `<g fill="#FFFFFF">${EYE.centers.map((cx) => capsule(cx, 0.7)).join('')}</g>` },
  {
    id: 'running', label: '运行中', note: '眼睛左右看并眨眼；系统开了「减少动态效果」时静止',
    eyes: `<g fill="#FFFFFF" fill-opacity="0.96"><g class="look"><g class="lids">${EYE.centers.map((cx) => capsule(cx, 1)).join('')}</g></g></g>`, motion: true
  },
  { id: 'completed', label: '已完成', note: '笑眼，右下绿底白勾', eyes: `<g fill="#FFFFFF">${EYE.centers.map((cx) => arch(cx)).join('')}</g>`, badge: marks.check },
  { id: 'failed', label: '失败', note: '愁眉（两只眼的上端向中间靠），红底白感叹号', eyes: `<g fill="#FFFFFF">${capsule(EYE.centers[0], 0.96, 22)}${capsule(EYE.centers[1], 0.96, -22)}</g>`, badge: marks.alert },
  { id: 'stopped', label: '已停止', note: '中止、达轮数上限或失联；暗眼，灰底白停止块', eyes: `<g fill="#FFFFFF">${EYE.centers.map((cx) => capsule(cx, 0.42)).join('')}</g>`, badge: marks.stop }
]

function faceSvg(state) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20" fill="none">${state.motion === true ? MOTION : ''}${state.eyes}${state.badge === undefined ? '' : badge(state.badge)}</svg>`
}

const source = Object.fromEntries(states.map((state) => [state.id, faceSvg(state)]))
for (const [id, svg] of Object.entries(source)) fs.writeFileSync(path.join(assetDir, `${id}.svg`), `${svg}\n`)

// 徽标单独一份：像素角色只借用结果徽标，不叠通用眼睛（角色自带五官）。
const badgeSource = Object.fromEntries(states
  .filter((state) => state.badge !== undefined)
  .map((state) => [state.id, `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20" fill="none">${badge(state.badge)}</svg>`]))
for (const [id, svg] of Object.entries(badgeSource)) fs.writeFileSync(path.join(assetDir, `badge-${id}.svg`), `${svg}\n`)

const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')

// 机身的八个身份色（与渲染层 lib/subagents.ts 的脸谱调色板同值）：实底 tile，浅底档的 ink 与深色主题 inkDark
const palette = [
  { id: 'red', tile: '#ef4444', ink: '#dc2626', inkDark: '#f87171' },
  { id: 'blue', tile: '#3b82f6', ink: '#2563eb', inkDark: '#60a5fa' },
  { id: 'green', tile: '#059669', ink: '#059669', inkDark: '#34d399' },
  { id: 'yellow', tile: '#d97706', ink: '#d97706', inkDark: '#fbbf24' },
  { id: 'purple', tile: '#a855f7', ink: '#9333ea', inkDark: '#c084fc' },
  { id: 'orange', tile: '#ea580c', ink: '#ea580c', inkDark: '#fb923c' },
  { id: 'pink', tile: '#db2777', ink: '#db2777', inkDark: '#f472b6' },
  { id: 'cyan', tile: '#0891b2', ink: '#0891b2', inkDark: '#22d3ee' }
]

const css = `
*{box-sizing:border-box}body{margin:0;padding:24px;font-family:var(--font-sans,system-ui),"Microsoft YaHei",sans-serif;background:var(--bg);color:var(--fg)}header{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:22px}.eyebrow{font-size:10px;letter-spacing:1.7px;color:var(--muted);margin-bottom:7px}h1{font-size:19px;line-height:1.3;letter-spacing:-.4px;margin:0;font-weight:650}.intro{font-size:12px;color:var(--muted);line-height:1.7;margin:7px 0 0}.theme{font-size:12px;border:1px solid var(--edge);background:transparent;color:var(--fg);padding:7px 11px;border-radius:6px;cursor:pointer}.section-title{display:flex;align-items:baseline;justify-content:space-between;font-size:12px;font-weight:600;gap:12px;margin:0 0 11px}.section-title span{font-size:11px;font-weight:400;color:var(--muted)}
body{--bg:#fff;--card:#fff;--fg:#25252b;--muted:#8b8b95;--edge:#e7e7ec;--hover:#f7f7fa}body[data-palette="dark"]{--bg:#1d1d23;--card:#222229;--fg:#e9e8ee;--muted:#91909d;--edge:#36353f;--hover:#2c2b35}
.face{position:relative;display:inline-block;flex:none;width:20px;height:20px;border-radius:28%;vertical-align:middle}.face>img{display:block;width:100%;height:100%}.face>span{position:absolute;inset:0;-webkit-mask-size:100% 100%;mask-size:100% 100%}
.grid{display:grid;grid-template-columns:76px repeat(5,minmax(0,1fr));border:1px solid var(--edge);border-radius:11px;overflow:hidden;background:var(--card)}.grid>div{display:flex;align-items:center;justify-content:center;min-height:54px;border-right:1px solid var(--edge);border-bottom:1px solid var(--edge)}.grid>div:nth-child(6n){border-right:0}.grid>div:nth-last-child(-n+6){border-bottom:0}.grid .head{font-size:11px;color:var(--muted);min-height:34px}.grid .name{justify-content:flex-start;padding-left:13px;font-size:11px;color:var(--fg)}
.zoom{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;margin-top:12px}.zoom>div{display:flex;flex-direction:column;align-items:center;gap:10px;padding:16px 6px 12px;background:var(--card);border:1px solid var(--edge);border-radius:11px;font-size:11px;color:var(--muted)}.zoom .face{width:72px;height:72px;border-radius:20px}.zoom b{font-size:12px;font-weight:500;color:var(--fg)}
.sizes{display:flex;align-items:center;gap:26px;padding:16px 18px;background:var(--card);border:1px solid var(--edge);border-radius:11px;flex-wrap:wrap}.sizes>div{display:flex;align-items:center;gap:9px;font-size:11px;color:var(--muted)}
.row{display:flex;align-items:center;gap:9px;min-height:30px;padding:3px 9px;border-radius:6px;font-size:13px}.row:hover{background:var(--hover)}.row .type{font-weight:500}.row .desc{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,Consolas,monospace;font-size:12px;color:var(--muted)}.row .status{flex:none;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.pop{width:300px;max-width:100%;padding:11px 14px;background:var(--card);border:1px solid var(--edge);border-radius:12px}.pop .group{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:500;color:var(--muted);margin-bottom:6px}.pop .item{display:flex;align-items:flex-start;gap:9px;padding:5px 6px;border-radius:6px}.pop .item:hover{background:var(--hover)}.pop .item .face{margin-top:1px}.pop .lines{min-width:0;flex:1}.pop .l1{font-size:13px;font-weight:500}.pop .l1 small{font-size:12px;font-weight:400;color:var(--muted);margin-left:6px}.pop .l2,.pop .l3{font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tabs{display:flex;align-items:flex-end;gap:2px;height:36px}.tab{display:flex;align-items:center;gap:7px;height:30px;padding:0 11px;border-radius:8px 8px 0 0;font-size:12px}.tab[aria-selected="true"]{background:var(--card);border:1px solid var(--edge);border-bottom-color:transparent}.pane{border:1px solid var(--edge);border-top:0;border-radius:0 0 11px 11px;background:var(--card)}.pane-head{display:flex;align-items:center;gap:8px;height:40px;padding:0 12px;border-bottom:1px solid var(--edge);font-size:13px}.pane-head .type{font-size:12px;color:var(--muted)}.pane-head .desc{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--muted)}.pane-head .status{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.setting{display:flex;align-items:center;gap:12px;padding:9px 6px;border-radius:8px}.setting:hover{background:var(--hover)}.setting .lines{min-width:0;flex:1}.setting .n{font-size:14px}.setting .d{font-size:12px;color:var(--muted);margin-top:2px}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:14px}.card{background:var(--card);border:1px solid var(--edge);border-radius:11px;padding:13px 14px}.card h3{font-size:12px;font-weight:600;margin:0 0 10px;color:var(--fg)}
.bottom{border-top:1px solid var(--edge);padding-top:13px;margin-top:22px;font-size:11px;line-height:1.7;color:var(--muted)}.bottom b{color:var(--fg);font-weight:500}.note{font-size:11px;color:var(--muted);margin:8px 0 0;line-height:1.7}
@media(max-width:640px){body{padding:16px}.grid{grid-template-columns:58px repeat(5,minmax(0,1fr))}.grid .name{padding-left:8px}.cols{grid-template-columns:1fr}.zoom{grid-template-columns:repeat(3,minmax(0,1fr))}}
`

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cogent · 子智能体脸谱</title><style>${css}</style></head>
<body data-palette="light"><header><div><div class="eyebrow">COGENT / AGENT FACES</div><h1>子智能体脸谱</h1><p class="intro">身份色圆角方块加一对眼睛，状态只换眼睛与右下角的徽标。</p></div><button class="theme" id="palette-button">切换深色预览</button></header>
<div class="section-title">八种身份色 × 五种状态<span>上排原尺寸 20px，下排放大看造型</span></div>
<div class="grid" id="grid"></div><div class="zoom" id="zoom"></div>
<div class="section-title" style="margin-top:22px">同一张脸的几个尺寸<span>14 / 16 / 20 / 40 / 64px</span></div><div class="sizes" id="sizes"></div>
<div class="section-title" style="margin-top:22px">放回界面里<span>对话里的行、会话状态浮窗、标签页与过程页、设置页头像</span></div>
<div class="cols">
<div class="card"><h3>对话里的行</h3><div id="rows"></div></div>
<div class="card"><h3>会话状态浮窗</h3><div class="pop" id="pop"></div></div>
<div class="card"><h3>标签页与过程页页头</h3><div class="tabs" id="tabs"></div><div class="pane"><div class="pane-head" id="pane-head"></div><div style="height:46px"></div></div></div>
<div class="card"><h3>设置页头像（浅底同色眼睛）</h3><div id="settings"></div></div>
</div>
<div class="bottom"><b>20 格画布 · 只画眼睛与徽标 · 机身颜色由界面给</b><p class="note">等待：排队等执行闸门或等你裁决，眼睛半透明。运行中：左右看并眨眼，系统开了「减少动态效果」时静止。已完成：笑眼加绿底白勾。失败：愁眉加红底白感叹号。已停止：中止、达轮数上限或失联，暗眼加灰底白停止块。</p></div>
<script>
const source=${JSON.stringify(source)};
const palette=${JSON.stringify(palette)};
const escape=${escape.toString()};
let paletteName='light';
// 与应用同一条渲染路径：叠加层作为独立图片文档，动画与「减少动态效果」都在图片内生效
const url=id=>'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(source[id]);
const solid=(id,color,size=20)=>'<span class="face" style="width:'+size+'px;height:'+size+'px;background:'+color+'"><img alt="" src="'+url(id)+'"></span>';
const tinted=(entry,size=40)=>{const ink=paletteName==='dark'?entry.inkDark:entry.ink;const tile=paletteName==='dark'?'color-mix(in srgb,'+ink+' 16%, transparent)':'color-mix(in srgb,'+ink+' 11%, transparent)';return '<span class="face" style="width:'+size+'px;height:'+size+'px;background:'+tile+'"><span style="-webkit-mask-image:url(&quot;'+url('waiting')+'&quot;);mask-image:url(&quot;'+url('waiting')+'&quot;);background:'+ink+'"></span></span>'};
const byId=Object.fromEntries(palette.map(entry=>[entry.id,entry]));
const row=(state,color,type,desc,status)=>'<div class="row">'+solid(state,byId[color].tile)+'<span class="type">'+type+'</span><span class="desc">'+escape(desc)+'</span><span class="status">'+status+'</span></div>';
function render(){
 document.body.dataset.palette=paletteName;
 document.getElementById('palette-button').textContent=paletteName==='light'?'切换深色预览':'切换浅色预览';
 const ids=['waiting','running','completed','failed','stopped'];
 const names={waiting:'等待',running:'运行中',completed:'已完成',failed:'失败',stopped:'已停止'};
 document.getElementById('grid').innerHTML='<div class="head"></div>'+ids.map(id=>'<div class="head">'+names[id]+'</div>').join('')+palette.map(entry=>'<div class="name">'+entry.id+'</div>'+ids.map(id=>'<div>'+solid(id,entry.tile)+'</div>').join('')).join('');
 document.getElementById('zoom').innerHTML=ids.map(id=>'<div>'+solid(id,byId.blue.tile,72)+'<b>'+names[id]+'</b></div>').join('');
 document.getElementById('sizes').innerHTML=['completed','running','failed'].map(id=>'<div>'+[14,16,20,40,64].map(size=>solid(id,byId.cyan.tile,size)).join('')+'<span>'+names[id]+'</span></div>').join('');
 document.getElementById('rows').innerHTML=[row('running','cyan','explore','找出登录入口','第 2 轮 · 正在执行 grep'),row('completed','blue','general','整理会议纪要','已完成 · 用时 7 秒'),row('waiting','purple','reviewer','审查改动','等待你审批'),row('failed','orange','general','抓取榜单数据','失败 · 用时 12 秒'),row('stopped','pink','explore','盘点依赖','已中止 · 用时 3 秒')].join('');
 document.getElementById('pop').innerHTML='<div class="group">'+solid('waiting',byId.green.tile,16)+'子智能体<span>运行中 2</span></div>'+[['running','cyan','agent-1','explore','列出桌面文件','第 3 轮'],['completed','blue','writer','general','起草周报','已完成 · 用时 7 秒'],['failed','orange','agent-2','explore','抓取榜单数据','失败 · 用时 12 秒']].map(([state,color,name,type,desc,status])=>'<div class="item">'+solid(state,byId[color].tile,16)+'<div class="lines"><div class="l1">'+name+'<small>'+type+'</small></div><div class="l2">'+desc+'</div><div class="l3">'+status+'</div></div></div>').join('');
 document.getElementById('tabs').innerHTML='<div class="tab" aria-selected="true">'+solid('running',byId.cyan.tile,16)+'agent-1</div><div class="tab" aria-selected="false">'+solid('completed',byId.blue.tile,16)+'writer</div>';
 document.getElementById('pane-head').innerHTML=solid('running',byId.cyan.tile,20)+'<span style="font-weight:500">agent-1</span><span class="type">explore</span><span class="desc">列出桌面文件</span><span class="status">第 3 轮 · 正在执行 ls</span>';
 document.getElementById('settings').innerHTML=[['explore','只读探索：找代码、读文件，不改任何东西','cyan'],['general','通用子智能体：继承全部工具，把交办的任务做完','blue'],['release-notes','发版说明：按提交记录起草版本说明','purple']].map(([name,description,color])=>'<div class="setting">'+tinted(byId[color])+'<div class="lines"><div class="n">'+name+'</div><div class="d">'+description+'</div></div></div>').join('');
}
document.getElementById('palette-button').addEventListener('click',()=>{paletteName=paletteName==='light'?'dark':'light';render()});
render();
</script></body></html>`
fs.writeFileSync(path.join(assetDir, '预览.html'), html)
console.log(JSON.stringify({ preview: path.join(assetDir, '预览.html'), assets: assetDir, svgFiles: states.length, badgeFiles: Object.keys(badgeSource).length }))
