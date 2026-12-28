/**
 * 页面 bootstrap（对话内 HTML 可视化）：主题、高度上报与有限消息桥，经扫描注入不可信 HTML。
 *
 * 移植自 T3 Code 固定提交 33035c322f3 `packages/shared/src/htmlRender.ts:466–576`（MIT，归因见
 * licenses/html-render/来源说明.md）。与 MCP Apps「不在不可信 HTML 中寻找插入点」的现行做法不同，
 * 这是有范围的例外（约定 §1.3）：只用于 bootstrap。CSP 与 sandbox 只走响应头，不进这份标记；
 * 插入点找错或找不到时，页面只缺主题变量与高度上报（停在占位高度），不构成提权。
 *
 * 桥消息一律很小：高度、链接地址、图片序号、Escape、滚动方向、输入通知。页面给的任何字节都不进宿主。
 * 宿主 → 页面有主题与重量请求：不在视口里的页面被浏览器节流，收不到自己的尺寸变化，消息与按需布局照常。
 *
 * 页面另有只读的主题桥 window.cogentTheme：画布里的图形拿不到 CSS 变量（图表库还要能解析颜色做悬停提亮），
 * get(name) 把变量解析成 rgb()/rgba()，非颜色变量原样给；主题每次应用后在 window 上派发 cogent:themechange。
 */
import { HTML_RENDER_PLUGIN_DOMAIN, HTML_RENDER_PLUGIN_SCHEME, HTML_RENDER_SCHEME } from '../../protocol'
import { blankNonMarkup, groupMatches } from './markup'
import { HTML_RENDER_BASE_CSS, HTML_RENDER_FONT_FACES, HTML_RENDER_PAGE_BACKGROUND, htmlRenderDefaultThemeDocument } from './theme'

export const HTML_RENDER_THEME_ELEMENT_ID = 'cogent-theme'
/** 主题应用之后派发在页面 window 上：画布里的图形要靠它重绘（CSS 自己会跟着变量变）。 */
export const HTML_RENDER_THEME_EVENT = 'cogent:themechange'
/** 内联展示的 URL 片段标记：页面不带动聊天滚动（scrollIntoView 只滚页内滚动容器）。 */
export const HTML_RENDER_CONTAIN_SCROLL_FRAGMENT = '&cogent-contain-scroll'
/** 页面根不铺底色的标记：对话内的实例直接透出宿主背景（对话没有独立阅读面，正文落在外壳渐变上）。 */
export const HTML_RENDER_CLEAR_BACKGROUND_FRAGMENT = '&cogent-clear-background'

/** 展示实例（对话内与全屏）在主题片段之后带上的标记；预览与导出不带，页面根照常铺底色。 */
export function htmlRenderDisplayFragment(): string {
  return `${HTML_RENDER_CONTAIN_SCROLL_FRAGMENT}${HTML_RENDER_CLEAR_BACKGROUND_FRAGMENT}`
}

// 主题读取桥：颜色经 1×1 画布解析。先填一个哨兵色再写要解析的值：写不进去（不是颜色）就原样返回。
const THEME_BRIDGE = String.raw`
var T=window.cogentTheme={appearance:"dark",get:function(n){
  var v=getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  if(!v||!x)return v;
  try{
    x.fillStyle="#010203";x.fillStyle=v;
    if(x.fillStyle==="#010203"&&v!=="#010203")return v;
    x.clearRect(0,0,1,1);x.fillRect(0,0,1,1);
    var d=x.getImageData(0,0,1,1).data;
    return d[3]===255?"rgb("+d[0]+","+d[1]+","+d[2]+")":"rgba("+d[0]+","+d[1]+","+d[2]+","+Math.round(d[3]/255*1000)/1000+")"
  }catch(e){return v}
}},x=null;
try{x=document.createElement("canvas").getContext("2d",{willReadFrequently:true})}catch(e){}
`

// 展示实例的页面根写 light dark，不写主题的明暗：写它，取用明暗随嵌入它的 iframe 元素（宿主按应用明暗设，见 HtmlRenderPage），
// 与浏览器判断「要不要在页面画布下铺不透明底」所比的那一边出自同一个值（Chromium 144 StyleEngine::UpdateColorSchemeBackground）。
// 写死明暗时两边各有各的来路——iframe 元素随宿主提交变，页面根要等主题消息走到才变——切换中对不上的那一帧会铺一层
// #121212 或白色，页面根算出来是透明的，却透不出宿主背景。预览与导出不在帧内展示，没有可随的元素，照旧写死。
const THEME_APPLIER = String.raw`
function a(t){
  if(!t||typeof t!=="object"||!t.variables||typeof t.variables!=="object")return;
  T.appearance=t.appearance==="light"?"light":"dark";
  var c=":root{color-scheme:"+(K?"light dark":T.appearance)+";";
  for(var k in t.variables){if(/^--[a-z0-9-]+$/.test(k))c+=k+":"+String(t.variables[k]).replace(/[;{}<>\\]/g,"")+";"}
  s.textContent=F+c+"}"+b;
  window.dispatchEvent(new Event("${HTML_RENDER_THEME_EVENT}"));
}
try{
  var m=/[#&]cogent-theme=([^&]*)/.exec(location.hash),A=false;
  if(m){a(JSON.parse(decodeURIComponent(m[1])));A=true;history.replaceState(history.state,"",location.pathname+location.search);}
}catch(e){}
`

const LINK_LISTENER = String.raw`
document.addEventListener("click",function(e){
  var l=e.isTrusted?e.composedPath().find(function(t){return t&&t.matches&&t.matches("a[href]")}):null,u;
  if(!l)return;
  try{u=new URL(l.getAttribute("href"),document.baseURI)}catch(x){return}
  if(!/^https?:$/.test(u.protocol)||u.href.split("#")[0]===location.href.split("#")[0])return;
  e.preventDefault();post("cogent/openLink",{id:"cogent-link-"+(++n),url:u.href,metaKey:e.metaKey,ctrlKey:e.ctrlKey});
},true);
`

// 只放大 Host 登记过的图片（内嵌时带 data-cogent-image 序号）；页面自己写的 data: 图片不走桥。
const IMAGE_LISTENER = String.raw`
document.addEventListener("click",function(e){
  var t=e.composedPath()[0],i;
  if(!e.isTrusted||e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||!t||t.tagName!=="IMG"||t.closest("a[href],button"))return;
  i=t.getAttribute("data-cogent-image");if(i===null||!/^\d{1,6}$/.test(i))return;
  setTimeout(function(){if(!e.defaultPrevented)post("cogent/openImage",{image:Number(i)})});
});
`

// 捕获阶段登记、冒泡之后再发：页面自己的监听器先处理，preventDefault 即不外传。
const ESCAPE_LISTENER = String.raw`
window.addEventListener("keydown",function(e){
  var f;
  if(!e.isTrusted||e.key!=="Escape"||e.isComposing||e.repeat||document.fullscreenElement||document.querySelector(":modal"))return;
  f=function(x){window.removeEventListener("keydown",f);if(x!==e||e.defaultPrevented||e.cancelBubble)return;post("cogent/escape")};
  window.addEventListener("keydown",f);setTimeout(function(){window.removeEventListener("keydown",f)});
},true);
`

// 帧内的滚轮与翻页键到不了宿主的滚动视口：页面装得下时浏览器会把滚动交给外层，宿主的吸底 owner 却看不见这次输入。
// 这里只报方向，滚不滚、吸不吸底仍由宿主唯一的跟随意图决定。可编辑控件与按钮上的方向键、空格是它们自己的操作，不报。
const SCROLL_INTENT_LISTENER = String.raw`
document.addEventListener("wheel",function(e){
  if(e.isTrusted&&!e.ctrlKey&&e.deltaY!==0)post("cogent/scroll",{dy:e.deltaY<0?-1:1});
},{passive:true,capture:true});
`

// 读者在页面里按下了鼠标或按键：此后页面长高属于读者自己的操作，宿主据此不再把它拉回末尾。
const INPUT_LISTENER = String.raw`
var Q=function(e){
  var t=e.composedPath()[0];
  return !e.isTrusted||e.defaultPrevented||e.isComposing||e.ctrlKey||e.metaKey||e.altKey||t&&(t.isContentEditable||/^(?:INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName));
};
document.addEventListener("pointerdown",function(e){if(e.isTrusted)post("cogent/input")},true);
document.addEventListener("keydown",function(e){
  var k;
  if(Q(e))return;
  post("cogent/input");
  k=e.key;
  if(k==="PageUp"||k==="Home"||k==="ArrowUp"||(k===" "&&e.shiftKey))post("cogent/scroll",{dy:-1});
  else if(k==="PageDown"||k==="End"||k==="ArrowDown"||(k===" "&&!e.shiftKey))post("cogent/scroll",{dy:1});
},true);
`

// 原生 scrollIntoView 会把帧外每个滚动容器都滚一遍（内嵌在聊天里就是整段聊天跟着跳）。
// 受控帧里它只滚页内滚动容器与页面自己的视口，由内向外、按浏览器规则对齐目标
//（block、inline、scroll-margin、scroll-padding、夹取偏移）后停下；固定定位的目标或祖先不动视口。
// 逐字移植 T3 的实现（提交 33035c3），保持其已验证的滚动语义：页面视口的滚动交给 window.scrollBy，接收者是窗口。
const CONTAINED_SCROLL_INTO_VIEW = String.raw`Element.prototype.scrollIntoView=function(v){var o=v!==null&&(typeof v==="object"||typeof v==="function")?v:{block:v===undefined||v===null||v?"start":"end"},B=o.block||"start",I=o.inline||"nearest",H=o.behavior||"auto",m=function(z){return parseFloat(z)||0;},g=getComputedStyle(this),r=this.getBoundingClientRect(),t=r.top-m(g.scrollMarginTop),b=r.bottom+m(g.scrollMarginBottom),l=r.left-m(g.scrollMarginLeft),R=r.right+m(g.scrollMarginRight),x=0,y=0,e=this,f=g.position==="fixed",d=function(a,z,lo,hi,k){var L=z-a>hi-lo;return k==="start"?a-lo:k==="end"?z-hi:k==="center"?(a+z-lo-hi)/2:a<lo&&z>hi?0:a<lo?L?z-hi:a-lo:z>hi?L?a-lo:z-hi:0;},w=function(top,left,c,s,go){var p=function(n){return m(s["scrollPadding"+n]);},n=s.direction==="rtl"?c.clientWidth-c.scrollWidth:0,dy=d(t-y,b-y,top+p("Top"),top+c.clientHeight-p("Bottom"),B),dx=d(l-x,R-x,left+p("Left"),left+c.clientWidth-p("Right"),I);dy=Math.max(-c.scrollTop,Math.min(c.scrollHeight-c.clientHeight-c.scrollTop,dy));dx=Math.max(n-c.scrollLeft,Math.min(n+c.scrollWidth-c.clientWidth-c.scrollLeft,dx));if(dx||dy)go({left:dx,top:dy,behavior:H});x+=dx;y+=dy;},u=document.scrollingElement||document.documentElement;while(!f){e=e.parentElement||(e.getRootNode&&e.getRootNode().host);if(!e)break;if(e===u||e===document.documentElement)continue;var h=getComputedStyle(document.documentElement),s=getComputedStyle(e),c=e.getBoundingClientRect();if(e===document.body&&h.overflowX+h.overflowY==="visiblevisible")continue;if(/auto|scroll|hidden/.test(s.overflowX+s.overflowY))w(c.top+e.clientTop,c.left+e.clientLeft,e,s,e.scrollBy.bind(e));f=s.position==="fixed";}if(!f)w(0,0,u,getComputedStyle(u),window.scrollBy.bind(window));};`

/**
 * 页面内容高度（CSS px，向上取整）：scrollHeight 至少是视口高度，页面比视口矮时取根元素盒高。
 * bootstrap 的高度上报与隐藏预览执行器的测量共用同一式子（executor.ts），展示与预览量的是同一个数。
 */
export const HTML_RENDER_CONTENT_HEIGHT = 'function(){var r=document.documentElement;return Math.ceil(r.scrollHeight>r.clientHeight?r.scrollHeight:r.getBoundingClientRect().height)}'

/** 供隐藏预览执行器在页面里求值：不含反引号与 `${`。 */
export const HTML_RENDER_CONTENT_HEIGHT_EXPRESSION = `(${HTML_RENDER_CONTENT_HEIGHT})()`

const BRIDGE = String.raw`
var p=window.parent!==window?window.parent:null,n=0;
function post(m,q){p.postMessage({jsonrpc:"2.0",method:m,params:q},"*")}
if(p){
  var h,o,z=function(f){
    var v=(${HTML_RENDER_CONTENT_HEIGHT})();
    if(v===h&&!f)return;h=v;post("cogent/size",{height:v});
  };
  if(window.ResizeObserver){o=new ResizeObserver(z);o.observe(document.documentElement)}
  document.addEventListener("DOMContentLoaded",function(){if(o&&document.body)o.observe(document.body);z()});
  window.addEventListener("load",z);
  window.addEventListener("message",function(e){
    var d=e.data;
    if(e.source!==p||!d||d.jsonrpc!=="2.0")return;
    if(d.method==="cogent/measure"){z(!0);return}
    if(d.method!=="cogent/theme")return;
    a({appearance:d.params.appearance,variables:d.params.variables});
  });
  ${LINK_LISTENER}${IMAGE_LISTENER}${ESCAPE_LISTENER}${SCROLL_INTENT_LISTENER}${INPUT_LISTENER}  if(P){${CONTAINED_SCROLL_INTO_VIEW}}
}
`

/** 注入页面的脚本；不含 `</script`、`<!--`、反引号与 `${`，可安全放进内联 script 元素。 */
export const HTML_RENDER_BOOTSTRAP_SCRIPT = [
  `(function(){var s=document.getElementById(${JSON.stringify(HTML_RENDER_THEME_ELEMENT_ID)});if(!s)return;`,
  // 注入时的样式表以基础样式收尾。不铺底色的那份由它去掉页面根的底色声明得到：样式只嵌一遍（每个页面都带着这段脚本）
  `var o=${JSON.stringify(HTML_RENDER_BASE_CSS)},Y=o.replace(${JSON.stringify(HTML_RENDER_PAGE_BACKGROUND)},"");`,
  `var P=/(?:#|&)cogent-contain-scroll(?:&|$)/.test(location.hash),K=/(?:#|&)cogent-clear-background(?:&|$)/.test(location.hash);`,
  // 展示实例的页面根不铺底色：主题每次应用都带上这一份
  `var b=K?Y:o;`,
  // 独立版和 IM3 的展示授权都提供字库路由，导出文件按系统字体栈回退。
  `var L=location.protocol===${JSON.stringify(`${HTML_RENDER_SCHEME}:`)}||(location.protocol===${JSON.stringify(`${HTML_RENDER_PLUGIN_SCHEME}:`)}&&location.hostname.endsWith(${JSON.stringify(`.${HTML_RENDER_PLUGIN_DOMAIN}`)}));`,
  // 展示 iframe 的 ICE 套接字不经 webRequest：在受控协议源下收掉 WebRTC 构造器（不波及导出文件与 IM3 宿主会话）。
  `if(L){try{delete window.RTCPeerConnection;delete window.webkitRTCPeerConnection;delete window.mozRTCPeerConnection}catch(e){}}`,
  `var F=L?${JSON.stringify(HTML_RENDER_FONT_FACES)}:"";if(F)s.textContent=F+s.textContent;`,
  THEME_BRIDGE,
  THEME_APPLIER,
  // 片段里没有主题时没人改写样式表：把注入时那一份换成不铺底色的
  `if(K&&!A&&s.textContent.slice(-o.length)===o)s.textContent=s.textContent.slice(0,-o.length)+Y;`,
  BRIDGE,
  '})();'
].join('')

/** 页面自己声明过 viewport meta 就不再补；每个 meta 只看第一个 name 属性（与浏览器一致）。 */
function hasViewportMeta(markup: string): boolean {
  for (const [, attrs = ''] of groupMatches(markup, /<meta(?=[\s/])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi)) {
    for (const match of groupMatches(attrs, /([^\s"'/<=>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      if (match[1]?.toLowerCase() !== 'name') continue
      if ((match[2] ?? match[3] ?? match[4])?.toLowerCase() === 'viewport') return true
      break
    }
  }
  return false
}

/**
 * 注入的标记：字符集、视口、主题样式表与 bootstrap；是否补 meta 看的是抹掉非标记后的扫描文本。
 * charset 只认插入点之前（insertAt 之前）的声明：写在 head 里的那一条会被这里的几 KB 顶出 1024 字节的
 * 预扫窗口，另存的成品没有响应头兜底，含中文时就会按本地编码解码。
 */
function bootstrapMarkup(markup: string, insertAt: number): string {
  return [
    /<meta\s[^<>]*charset/i.test(markup.slice(0, insertAt)) ? '' : '<meta charset="utf-8">',
    hasViewportMeta(markup) ? '' : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style id="${HTML_RENDER_THEME_ELEMENT_ID}">${htmlRenderDefaultThemeDocument()}</style>`,
    `<script>${HTML_RENDER_BOOTSTRAP_SCRIPT}</script>`
  ].join('')
}

/**
 * 把 bootstrap 放进页面：依次找 `<head>`、`<html>`、文档开头的 doctype，都没有就补一份 doctype 与 head
 * 并放在最前（片段因此也是标准模式）。查找只在等长空白的扫描文本上进行——注释、脚本与 template
 * 里出现的 `<head>` 不会被当成插入点；找不到时页面照常渲染，只缺主题与高度上报。
 */
export function injectHtmlRenderBootstrap(html: string): string {
  const scan = blankNonMarkup(html)
  const headOpen = /<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan)
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length
    return html.slice(0, at) + bootstrapMarkup(scan, at) + html.slice(at)
  }
  const htmlOpen = /<html(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan)
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length
    return `${html.slice(0, at)}<head>${bootstrapMarkup(scan, at)}</head>${html.slice(at)}`
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)
  if (doctype) {
    const at = doctype[0].length
    return `${html.slice(0, at)}<head>${bootstrapMarkup(scan, at)}</head>${html.slice(at)}`
  }
  return `<!doctype html><head>${bootstrapMarkup(scan, 0)}</head>${html}`
}
