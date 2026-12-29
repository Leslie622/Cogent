/**
 * 七场景点阵特效引擎（Canvas 2D，无第三方依赖）。
 *
 * 来源：用户 demo `logo-dots.js`（AXCHAT / TEXT & CHAT / IMAGE GEN / VIDEO STREAM /
 * AUDIO WAVE / FILE / BROWSER 七个场景）。移植为 TypeScript 并接入 React 组件
 * `LogoDots.tsx`：去掉页面自动挂载与 window 全局，增加 `paused`（被设置弹窗遮挡时暂停）、
 * `color`（跟随应用明暗）与 `setQuality` 运行时切换。各场景复用固定采样点，随窗口等比缩放。
 * IM3 用局部画布和外围 SVG 图元控制软件合成开销。
 *
 * 主页按场景和明暗主题选择点色，切幕时插值；其他调用可继承容器的点色与强调色。
 */
import type { HexColor } from '@/lib/hex-color';

const TAU = Math.PI * 2;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const AUTO_MS = 5200;
const COLOR_TRANSITION_MS = 750;
const BREATH_CYCLE_SECONDS = 4;
const SVG_NS = 'http://www.w3.org/2000/svg';
const SOFTWARE_FRAME_INTERVAL = 1000 / 30;
const SIMULATION_STEP_MS = 1000 / 60;
const LARGE_VIEWPORT_PIXELS = 4_000_000;
const AMBIENT_COUNT = 220;
const LITE_SPACING_SCALE = 1.35;

/** 复用原大窗口的采样密度，显示尺寸可单独放大。 */
const REFERENCE_ARTWORK_SIZE = { width: 760, height: 480 };

/* Adaptive backing-store budget: on huge DPR-2 screens (or GPU-less
   machines driving a 4K panel) the canvas resolution is reduced just enough
   to stay under ~4.2 megapixels. At 1280×800 / 1366×768 / phones this never
   kicks in (DPR stays at the device value, capped at 2). */
const MAX_CANVAS_PIXELS = 4_200_000;

const SCENE_SPACING_SCALE = 1.075;
const DOT_RADIUS_SCALE = 1.3;

const VIEW_BOX = { x: 0, y: 0, width: 120, height: 90 };
const AXCHAT_BOX = { x: 0, y: 0, width: 120, height: 106.11 };

const DEFAULT_LABEL =
  '点阵交互视觉：AXCHAT、TEXT & CHAT、IMAGE GEN、VIDEO STREAM、AUDIO WAVE、FILE、BROWSER 七个场景自动轮播，点阵随光标流动，点击画布可切换到下一个场景';

/** 这些目标及其内部不触发点阵爆散切幕（弹层/菜单是 portal，不在输入区 DOM 内）。 */
const IGNORE_POINTER_TARGETS = [
  'a', 'button', 'input', 'select', 'textarea', '[contenteditable="true"]',
  '[role="button"]', '[role="slider"]', '[role="menu"]', '[role="listbox"]',
  '[role="dialog"]', '[role="alertdialog"]', '[data-dot-hud]', '[data-logo-dots-ignore]',
  '[data-slot="popover-content"]', '[data-slot="dropdown-menu-content"]',
  '[data-slot="dropdown-menu-sub-content"]', '[data-slot="context-menu-content"]',
  '[data-slot="context-menu-sub-content"]', '[data-slot="select-content"]',
  '[data-slot="combobox-content"]', '[data-slot="dialog-content"]',
  '[data-slot="alert-dialog-content"]', '[data-slot="hover-card-content"]',
  '[data-slot="tooltip-content"]', '[data-slot="interface-skin-content"]',
].join(', ');

export type LogoDotsQuality = 'high' | 'lite';
export type LogoDotsScenePalette = 'light' | 'dark';

export interface LogoDotsOptions {
  autoplay?: boolean;
  quality?: LogoDotsQuality;
  label?: string | false;
  paused?: boolean;
  color?: string;
  /** 使用指定明暗色板，并在切幕时混合场景颜色。 */
  scenePalette?: LogoDotsScenePalette;
  /** 右下角场景 HUD；主页等嵌入场景可关掉（默认开） */
  hud?: boolean;
  /** 造型采样框的最大宽高（CSS px）与高度占容器比例 */
  artworkMaxWidth?: number;
  artworkMaxHeight?: number;
  artworkMaxHeightRatio?: number;
  /** 造型中心在画布高度的比例（0–1）；不设则沿用 demo 的垂直居中偏上 */
  artworkCenterY?: number;
  /** 主画布后备缓冲的像素预算（默认 420 万）；铺满大内容区的背景可调低以换帧率 */
  pixelBudget?: number;
  /** 软件合成窗口用局部画布绘制主体，用 SVG 图元绘制散布在容器中的浮尘与拖尾 */
  softwareRendering?: boolean;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Vec2 {
  x: number;
  y: number;
}

type IdleType = 'breathe' | 'bob' | 'shimmer' | 'scan' | 'bounce' | 'twinkle';

interface LogoDotsScene {
  id: string;
  label: string;
  box: Box;
  path: string;
  fillRule?: CanvasFillRule;
  density?: number;
  softEdge?: boolean;
  idle: IdleType;
  breatheScale?: number;
  colors: Record<LogoDotsScenePalette, HexColor>;
}

interface Params {
  spacing: number;
  dotRadius: number;
  influence: number;
  push: number;
  burst: number;
}

interface SamplePoint {
  x: number;
  y: number;
  w?: number;
}

interface ScenePoint {
  x: number;
  y: number;
  weight: number;
  seed: number;
}

interface SceneDot extends ScenePoint {
  visible: boolean;
}

interface ReferenceArtwork {
  scenes: Array<{ scale: number; dots: SceneDot[] }>;
  slotCount: number;
  spacing: number;
  dotRadius: number;
}

interface Dot {
  homeX: number;
  homeY: number;
  visible: boolean;
  ambient: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  alpha: number;
  lit: number;
  spring: number;
  seed: number;
  radius: number;
}

interface Particle {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
}

interface ParticleElements {
  group: SVGGElement;
  tail: SVGLineElement;
  dot: SVGCircleElement;
}

interface DustElement {
  circle: SVGCircleElement;
  paintKey: string;
}

const circlePath = (cx: number, cy: number, r: number) =>
  `M ${cx - r} ${cy} a ${r} ${r} 0 1 0 ${2 * r} 0 a ${r} ${r} 0 1 0 ${-2 * r} 0 Z`;

const roundRectPath = (x: number, y: number, w: number, h: number, r: number) => {
  r = Math.min(r, w / 2, h / 2);
  return [
    `M ${x + r} ${y}`,
    `H ${x + w - r}`,
    `A ${r} ${r} 0 0 1 ${x + w} ${y + r}`,
    `V ${y + h - r}`,
    `A ${r} ${r} 0 0 1 ${x + w - r} ${y + h}`,
    `H ${x + r}`,
    `A ${r} ${r} 0 0 1 ${x} ${y + h - r}`,
    `V ${y + r}`,
    `A ${r} ${r} 0 0 1 ${x + r} ${y}`,
    'Z',
  ].join(' ');
};

/* --------------------------- Exact scene definitions ---------------------- */

/* AXCHAT emblem, traced from the supplied image and symmetrised.
   Outer silhouette (rounded arch, slanted sides, rounded feet, concave bottom)
   plus the cut-out wavy-top inverted triangle, drawn with even-odd fill.
   Box: 120 × 106.11. The cut-out keeps the source image's slight left offset. */
const AXCHAT_PATH = [
  // outer silhouette (right half then mirrored left half)
  'M60.00 0.00',
  'C64.08 0.00 68.24 1.51 71.53 4.01',
  'C73.00 5.14 74.30 6.47 75.41 7.94',
  'C76.54 9.43 77.48 11.06 78.41 12.69',
  'C82.08 19.10 85.69 25.52 89.30 31.95',
  'C96.65 45.05 103.97 58.20 111.40 71.25',
  'C113.29 74.56 115.19 77.87 117.01 81.24',
  'C117.93 82.95 118.84 84.68 119.39 86.50',
  'C120.04 88.71 120.17 91.06 119.77 93.35',
  'C119.12 97.08 117.06 100.65 114.06 102.98',
  'C110.86 105.47 106.60 106.54 102.67 105.95',
  'C98.84 105.37 95.33 103.21 91.88 101.23',
  'C88.68 99.40 85.53 97.72 82.35 95.94',
  'C75.39 92.04 68.37 87.96 60.00 87.96',
  'C51.63 87.96 44.61 92.04 37.65 95.94',
  'C34.47 97.72 31.32 99.40 28.12 101.23',
  'C24.67 103.21 21.16 105.37 17.33 105.95',
  'C13.40 106.54 9.14 105.47 5.94 102.98',
  'C2.94 100.65 0.88 97.08 0.23 93.35',
  'C-0.17 91.06 -0.04 88.71 0.61 86.50',
  'C1.16 84.68 2.07 82.95 2.99 81.24',
  'C4.81 77.87 6.71 74.56 8.60 71.25',
  'C16.03 58.20 23.35 45.05 30.70 31.95',
  'C34.31 25.52 37.92 19.10 41.59 12.69',
  'C42.52 11.06 43.46 9.43 44.59 7.94',
  'C45.70 6.47 47.00 5.14 48.47 4.01',
  'C51.76 1.51 55.92 0.00 60.00 0.00 Z',
  // cut-out: wavy-top inverted triangle (slightly left of centre, like the source)
  'M59.35 46.62',
  'C62.10 46.62 64.51 46.17 66.81 44.88',
  'C68.98 43.67 71.00 41.48 73.27 41.38',
  'C75.57 41.27 78.12 43.28 78.42 45.61',
  'C78.57 46.78 78.15 48.03 77.62 49.19',
  'C77.11 50.30 76.49 51.32 75.88 52.34',
  'C73.35 56.59 70.98 60.87 68.61 65.18',
  'C67.45 67.31 66.28 69.44 64.94 71.49',
  'C63.65 73.46 62.32 74.76 59.35 74.76',
  'C56.38 74.76 55.05 73.46 53.76 71.49',
  'C52.42 69.44 51.25 67.31 50.09 65.18',
  'C47.71 60.87 45.35 56.59 42.82 52.34',
  'C42.21 51.32 41.59 50.30 41.08 49.19',
  'C40.55 48.03 40.13 46.78 40.28 45.61',
  'C40.58 43.28 43.13 41.27 45.42 41.38',
  'C47.70 41.48 49.72 43.67 51.89 44.88',
  'C54.19 46.17 56.60 46.62 59.35 46.62 Z',
].join(' ');

const CHAT_PATH =
  'M24 6 H96 A18 18 0 0 1 114 24 V54 A18 18 0 0 1 96 72 H52 L24 88 V72 H24 A18 18 0 0 1 6 54 V24 A18 18 0 0 1 24 6 Z';

const IMAGE_PATH = [
  'M20 5 H100 A12 12 0 0 1 112 17 V73 A12 12 0 0 1 100 85 H20 A12 12 0 0 1 8 73 V17 A12 12 0 0 1 20 5 Z',
  circlePath(36, 26, 8.5),
  'M16 75 L46 38 L66 62 L80 46 L104 75 Z',
].join(' ');

const VIDEO_PATH =
  'M18 14 H74 A12 12 0 0 1 86 26 V64 A12 12 0 0 1 74 76 H18 A12 12 0 0 1 6 64 V26 A12 12 0 0 1 18 14 Z M94 26 L116 12 V78 L94 64 Z';

const AUDIO_HEIGHTS = [28, 52, 72, 86, 72, 52, 28];
const AUDIO_PATH = (() => {
  const step = 120 / AUDIO_HEIGHTS.length;
  return AUDIO_HEIGHTS.map((h, i) => {
    const x = step * (i + 0.5);
    return `M${x - 5.5} ${45 - h / 2 + 5.5} a5.5 5.5 0 0 1 11 0 V${45 + h / 2 - 5.5} a5.5 5.5 0 0 1 -11 0 Z`;
  }).join(' ');
})();

/* FILE: a document sheet with a chamfered/folded top-right corner and three
   punched-out text lines. Filled with even-odd: sheet = filled, cut-outs = empty. */
const FILE_PATH = [
  'M35 6 H70 L95 31 V75 Q95 85 85 85 H35 Q25 85 25 75 V15 Q25 6 35 6 Z',
  // folded corner cut-out
  'M73 14 L87 28 H79 Q73 28 73 22 Z',
  // text lines
  roundRectPath(39, 46, 44, 5.6, 2.8),
  roundRectPath(39, 58, 44, 5.6, 2.8),
  roundRectPath(39, 70, 30, 5.6, 2.8),
].join(' ');

/* BROWSER: a wireframe globe (经纬线圆球), drawn with NONZERO winding so the
   grid lines can cross without even-odd cancelling the intersections:
     +1  outer disc (clockwise, R = 37)       → filled rim
     -1  inner disc (counter-clockwise, 29.5) → punched out (7.5-unit rim)
     +1  left / right meridian crescents      → bold curved vertical lines
     +1  two horizontal latitude bands        → 6.8-unit parallels across
   Overlapping +1 +1 bands wind to 2 and stay solid. */
const BROWSER_PATH = [
  // outer disc (+1) and inner hole (-1): R = 37, r = 29.5, rim 7.5 units thick
  'M23 45 a37 37 0 1 1 74 0 a37 37 0 1 1 -74 0 Z',
  'M30.5 45 a29.5 29.5 0 1 0 59 0 a29.5 29.5 0 1 0 -59 0 Z',
  // two curved meridians (outer rx 18, inner rx 10.5, ry 33): 7.5 wide at the
  // equator, poles at y = 12 / 78 merging into the rim
  'M60 12 A10.5 33 0 0 0 60 78 A18 33 0 0 1 60 12 Z',
  'M60 12 A18 33 0 0 1 60 78 A10.5 33 0 0 0 60 12 Z',
  // two latitude bands (6.8 thick, centres y = 33.2 / 56.8), ends join the rim
  roundRectPath(29, 29.8, 62, 6.8, 3.4),
  roundRectPath(29, 53.4, 62, 6.8, 3.4),
].join(' ');

const SCENE_DEFS: readonly LogoDotsScene[] = [
  {
    id: 'axchat',
    label: 'AXCHAT',
    box: AXCHAT_BOX,
    path: AXCHAT_PATH,
    fillRule: 'evenodd',
    idle: 'breathe',
    colors: { light: '#2ea6df', dark: '#2ea6df' }, // 取自 IM3 的 AXCHAT 图标主色
  },
  {
    id: 'chat', label: 'TEXT & CHAT', box: VIEW_BOX, path: CHAT_PATH, idle: 'bob',
    colors: { light: '#07c160', dark: '#7ee2a8' }, // 浅色取微信绿 #07c160
  },
  {
    id: 'image',
    label: 'IMAGE GEN',
    box: VIEW_BOX,
    path: IMAGE_PATH,
    fillRule: 'evenodd',
    idle: 'shimmer',
    colors: { light: '#70396d', dark: '#e0a6d8' },
  },
  {
    id: 'video', label: 'VIDEO STREAM', box: VIEW_BOX, path: VIDEO_PATH, idle: 'scan',
    colors: { light: '#813c39', dark: '#f0a296' },
  },
  {
    id: 'audio', label: 'AUDIO WAVE', box: VIEW_BOX, path: AUDIO_PATH, idle: 'bounce',
    colors: { light: '#58418f', dark: '#b8a5fb' },
  },
  {
    id: 'file',
    label: 'FILE',
    box: VIEW_BOX,
    path: FILE_PATH,
    fillRule: 'evenodd',
    density: 0.8, // line-art icon: sample this scene 20% finer for a fuller matrix
    idle: 'breathe', // 与 AXCHAT 一致的径向波纹呼吸
    colors: { light: '#ffda72', dark: '#ffda72' }, // 取自用户提供的文件黄色
  },
  {
    id: 'browser',
    label: 'BROWSER',
    box: VIEW_BOX,
    path: BROWSER_PATH,
    fillRule: 'nonzero',
    density: 0.86, // bold strokes on a nearly standard grid: dense yet tidy
    softEdge: true, // coverage-weighted boundary dots keep the circular rim smooth
    idle: 'breathe',
    breatheScale: 0.09,
    colors: { light: '#000000', dark: '#ffffff' }, // 浅色黑、深色白，保证深色背景可见
  },
];

const SCENE_LABELS = SCENE_DEFS.map((s) => s.label);

/* ------------------------------ Small helpers ----------------------------- */

function fitBox(box: Box, W: number, H: number) {
  const { width, height } = REFERENCE_ARTWORK_SIZE;
  const w = W * 0.96;
  const h = H * (1 - 0.04 * width / height);
  const scale = Math.min(w / box.width, h / box.height);
  return {
    scale,
    dx: (W - box.width * scale) / 2,
    dy: (H - box.height * scale) / 2,
  };
}

/* Base particle parameters from a reference width in CSS pixels. */
function getParams(sizePx: number): Params {
  const t = Math.min(Math.max(sizePx / 100, 6), 10);
  return {
    spacing: t,
    dotRadius: 0.18 * t,
    influence: 25 * t,
    push: 4 * t,
    burst: 1.4 * t,
  };
}

/* Deterministic angle for a dot, used as its idle phase and ripple seed. */
function hashAngle(x: number, y: number): number {
  const r = 43758.5453 * Math.sin(12.9898 * x + 78.233 * y);
  return (r - Math.floor(r)) * TAU;
}

function approach(current: number, target: number, rate: number, eps = 0.01): number {
  const next = current + (target - current) * rate;
  return Math.abs(target - next) < eps ? target : next;
}

function mixRgb(from: number, to: number, amount: number): number {
  const channel = (shift: number) => {
    const start = (from >> shift) & 255;
    const end = (to >> shift) & 255;
    return Math.round(start + (end - start) * amount);
  };
  return (channel(16) << 16) | (channel(8) << 8) | channel(0);
}

/* Grid-sample alpha from an offscreen mask. Samples are laid out symmetrically
   around the offscreen centre (rather than starting at step/2 from the top-left
   corner), so a symmetric glyph yields a symmetric dot pattern. */
function sampleAlpha(data: Uint8ClampedArray, w: number, h: number, step: number, threshold = 128, soft = false): SamplePoint[] {
  const pts: SamplePoint[] = [];
  if (step <= 0) return pts;
  const cx = w / 2;
  const cy = h / 2;
  const nx = Math.floor(cx / step + 1e-9);
  const ny = Math.floor(cy / step + 1e-9);

  if (!soft) {
    for (let ky = -ny; ky <= ny; ky++) {
      const y = cy + ky * step;
      if (y < 0 || y >= h) continue;
      const row = Math.floor(y) * w;
      for (let kx = -nx; kx <= nx; kx++) {
        const x = cx + kx * step;
        if (x < 0 || x >= w) continue;
        const idx = (row + Math.floor(x)) * 4 + 3;
        if (data[idx] >= threshold) pts.push({ x, y });
      }
    }
    return pts;
  }

  /* Soft-edge mode (used by BROWSER): instead of a binary "centre pixel inside?"
     test, average the mask over a 5×5 footprint covering one grid cell. Nodes
     that only partially touch the shape are kept as smaller dots (weight < 1),
     so curved outlines are anti-aliased in dot size and read as smooth circles
     instead of one-dot staircases. Interior nodes keep weight 1. */
  const sampleOffsets = [-0.4, -0.2, 0, 0.2, 0.4];
  const low = 0.14;
  const full = 0.72;
  for (let ky = -ny; ky <= ny; ky++) {
    const y = cy + ky * step;
    if (y < 0 || y >= h) continue;
    for (let kx = -nx; kx <= nx; kx++) {
      const x = cx + kx * step;
      if (x < 0 || x >= w) continue;
      let sum = 0;
      for (let oy = 0; oy < 5; oy++) {
        const py = Math.max(0, Math.min(h - 1, Math.floor(y + sampleOffsets[oy] * step)));
        const row = py * w;
        for (let ox = 0; ox < 5; ox++) {
          const px = Math.max(0, Math.min(w - 1, Math.floor(x + sampleOffsets[ox] * step)));
          sum += data[(row + px) * 4 + 3];
        }
      }
      const cov = sum / (25 * 255);
      if (cov < low) continue;
      let weight = 1;
      if (cov < full) {
        weight = 0.46 + 0.54 * ((cov - low) / (full - low));
      }
      pts.push({ x, y, w: Math.max(0.46, Math.min(1, weight)) });
    }
  }
  return pts;
}

/*
 * Expand a scene's sampled points to the global slot count f.
 * The reference does this so every scene has exactly f dots:
 * extra slots repeat the last selected point but only the first slot of each
 * run is `visible`. Invisible slots fade out, and when a later scene needs
 * more visible dots they fade back in.
 */
function expandScenePoints(points: ScenePoint[], f: number): SceneDot[] {
  const out: SceneDot[] = [];
  if (points.length === 0) {
    return Array<SceneDot>(f).fill({ x: 0, y: 0, weight: 0, seed: 0, visible: false });
  }
  let prev = -1;
  for (let n = 0; n < f; n++) {
    const idx = Math.min(Math.floor((n * points.length) / f), points.length - 1);
    const p = points[idx];
    out.push({ ...p, visible: idx !== prev });
    prev = idx;
  }
  return out;
}

const referenceByQuality = new Map<LogoDotsQuality, ReferenceArtwork>();

/** 每档质量只在设计尺寸上采样一次，窗口变化时等比投影这组点。 */
function getReferenceArtwork(quality: LogoDotsQuality): ReferenceArtwork {
  const cached = referenceByQuality.get(quality);
  if (cached) return cached;

  const { width, height } = REFERENCE_ARTWORK_SIZE;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('LogoDots: Canvas 2D is not supported in this browser.');

  const base = getParams(VIEW_BOX.width * fitBox(VIEW_BOX, width, height).scale);
  const spacing = base.spacing * (quality === 'lite' ? LITE_SPACING_SCALE : 1);
  const sampled = SCENE_DEFS.map((scene) => {
    const fit = fitBox(scene.box, width, height);
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate(fit.dx, fit.dy);
    ctx.scale(fit.scale, fit.scale);
    ctx.translate(-scene.box.x, -scene.box.y);
    ctx.fillStyle = '#ffffff';
    ctx.fill(new Path2D(scene.path), scene.fillRule ?? 'nonzero');
    ctx.restore();

    const { data } = ctx.getImageData(0, 0, width, height);
    const step = spacing * SCENE_SPACING_SCALE * (scene.density ?? 1);
    const points = sampleAlpha(data, width, height, step, 128, scene.softEdge).map((point) => ({
      x: point.x - width / 2,
      y: point.y - height / 2,
      weight: point.w ?? 1,
      seed: hashAngle(point.x, point.y),
    }));
    points.sort((a, b) => {
      const angle = Math.atan2(a.y, a.x) - Math.atan2(b.y, b.x);
      return angle !== 0 ? angle : Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y);
    });
    return { points, scale: fit.scale };
  });

  const slotCount = Math.max(...sampled.map(({ points }) => points.length));
  const artwork = {
    slotCount,
    spacing: spacing * SCENE_SPACING_SCALE,
    dotRadius: spacing * 0.16 * DOT_RADIUS_SCALE,
    scenes: sampled.map(({ points, scale }) => ({ scale, dots: expandScenePoints(points, slotCount) })),
  };
  referenceByQuality.set(quality, artwork);
  return artwork;
}

/* -------------------------------- Component ------------------------------- */

export class LogoDots {
  readonly root: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  private readonly viewport: HTMLElement;
  private readonly decorations: SVGSVGElement | null;
  private canvasBounds: Box = { x: 0, y: 0, width: 0, height: 0 };
  private dustElements: DustElement[] = [];
  private readonly particleElements: Array<ParticleElements | undefined> = [];
  private frameInterval = 0;
  private lastPaintAt: number | null = null;
  private nextPaintAt = 0;
  private sceneStartedAt = 0;
  private scenePalette: LogoDotsScenePalette | undefined;
  private sceneColor = 0;
  private colorTransition: { from: number; to: number; elapsed: number } | null = null;
  autoplay: boolean;
  quality: LogoDotsQuality;
  paused: boolean;
  color: string | null;
  hudEnabled: boolean;
  artworkMaxWidth: number;
  artworkMaxHeight: number;
  artworkMaxHeightRatio: number | null;
  artworkCenterY: number | null;
  pixelBudget: number;
  createdCanvas: boolean;
  createdHud: boolean;
  ctx: CanvasRenderingContext2D;

  /* Sizing / layout state */
  w: number;
  h: number;
  dpr: number;
  compact: boolean;
  artworkWidth: number;
  artworkHeight: number;
  offsetX: number;
  offsetY: number;
  center: Vec2;
  params: Params;

  /* Scene / dot field state */
  private artwork: ReferenceArtwork;
  private sceneScales: number[] = [];
  readonly scenes: readonly LogoDotsScene[];
  current: number;
  f: number;
  total: number;
  dots: Dot[];
  px: Float32Array;
  py: Float32Array;
  pr: Float32Array;
  bucketLists: number[][];
  dustBucketLists: number[][];
  bucketCounts: Int32Array;
  candidates: Int32Array;
  candidateStride: number;
  candCount: number;

  /* HUD */
  hud: HTMLDivElement | null;
  hudCount: HTMLSpanElement | null;
  hudScene: HTMLSpanElement | null;
  tickButtons: HTMLButtonElement[];

  /* Interaction state */
  pointer: { x: number; y: number; vx: number; vy: number; spawnAccum: number };
  shockwave: { x: number; y: number; radius: number; maxRadius: number; strength: number };
  particles: Particle[];
  particleIndex: number;

  /* Timing / lifecycle */
  time: number;
  raf: number;
  autoTimer: ReturnType<typeof setInterval> | null;
  visible: boolean;
  destroyed: boolean;
  colors: { ink: string; accent: string };
  reduced: MediaQueryList;
  darkScheme: MediaQueryList;
  resizeObserver: ResizeObserver | null = null;
  intersectionObserver: IntersectionObserver | null = null;
  mutationObserver: MutationObserver | null = null;

  _tick: (ts: number) => void;
  _onPointerMove: (e: PointerEvent) => void;
  _onPointerDown: (e: PointerEvent) => void;
  _onPointerLeave: () => void;
  _onResize: () => void;
  _onMotionPreference: () => void;
  _onDocumentVisibility: () => void;
  _onSchemeChange: () => void;
  _onThemeMutation: () => void;
  _onWindowResize: () => void;
  _onPageHide: () => void;

  /**
   * @param target 容器元素或现成的 canvas
   * @param options 自动轮播、质量、无障碍标签、暂停与点色覆盖
   */
  constructor(target: HTMLElement | HTMLCanvasElement, options: LogoDotsOptions = {}) {
    this.root = target;
    this.autoplay = options.autoplay !== false;
    /* 'high' (default) or 'lite' for very old / GPU-less machines: coarser grid,
       fewer dots, DPR capped at 1.25 and a smaller pixel budget. */
    this.quality = options.quality === 'lite' ? 'lite' : 'high';
    this.paused = Boolean(options.paused);
    this.color = options.color ?? null;
    this.scenePalette = options.scenePalette;
    this.hudEnabled = options.hud !== false;
    this.artworkMaxWidth = options.artworkMaxWidth ?? 880;
    this.artworkMaxHeight = options.artworkMaxHeight ?? Number.POSITIVE_INFINITY;
    this.artworkMaxHeightRatio = options.artworkMaxHeightRatio ?? null;
    this.artworkCenterY = options.artworkCenterY ?? null;
    this.pixelBudget = options.pixelBudget ?? MAX_CANVAS_PIXELS;
    this.createdCanvas = false;
    this.createdHud = false;

    /* Canvas: either supplied directly or created inside the container. */
    if (target instanceof HTMLCanvasElement) {
      this.canvas = target;
      this.canvas.classList.add('logo-dots__canvas', 'logo-dots__canvas--bare');
    } else {
      const canvas = document.createElement('canvas');
      canvas.className = 'logo-dots__canvas';
      this.canvas = canvas;
      this.createdCanvas = true;
    }

    /* Accessibility: a label makes it an image; empty/"none" makes it decorative. */
    const label = options.label !== undefined ? options.label : target.dataset.label;
    const effectiveLabel = label === undefined ? DEFAULT_LABEL : label;
    if (!effectiveLabel || effectiveLabel === 'none' || effectiveLabel === 'false') {
      this.canvas.setAttribute('aria-hidden', 'true');
      this.canvas.removeAttribute('role');
      this.canvas.removeAttribute('aria-label');
    } else {
      this.canvas.setAttribute('role', 'img');
      this.canvas.setAttribute('aria-label', effectiveLabel);
    }

    const ctx = this.canvas.getContext('2d');
    if (!ctx) {
      throw new Error('LogoDots: Canvas 2D is not supported in this browser.');
    }
    this.ctx = ctx;
    this.artwork = getReferenceArtwork(this.quality);
    this.decorations = this.createdCanvas && options.softwareRendering
      ? document.createElementNS(SVG_NS, 'svg')
      : null;
    this.viewport = this.decorations ? this.root : this.canvas;
    if (this.createdCanvas) {
      this.root.classList.add('logo-dots');
      if (this.decorations) {
        this.decorations.setAttribute('class', 'logo-dots__decorations');
        this.decorations.setAttribute('aria-hidden', 'true');
        this.canvas.classList.add('logo-dots__canvas--artwork');
        this.root.appendChild(this.decorations);
      }
      this.root.appendChild(this.canvas);
    }

    /* Sizing / layout state */
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.compact = false;
    this.artworkWidth = 0;
    this.artworkHeight = 0;
    this.offsetX = 0;
    this.offsetY = 0;
    this.center = { x: 0, y: 0 };
    this.params = getParams(0);

    /* Scene / dot field state */
    this.scenes = SCENE_DEFS;   // read-only scene metadata (id, label, box, path, idle)
    this.current = 0;
    this.f = 0;               // global slot count (= largest sampled scene)
    this.total = 0;
    this.dots = [];               // live dots: f icon slots + ambient dust
    this.px = new Float32Array(0);
    this.py = new Float32Array(0);
    this.pr = new Float32Array(0);
    this.bucketLists = Array.from({ length: 21 }, () => []); // dot indices per alpha bucket
    this.dustBucketLists = Array.from({ length: 21 }, () => []); // ambient dust buckets (fixed ink under scenePalette)
    this.bucketCounts = new Int32Array(21);
    this.candidates = new Int32Array(42);        // lit icon dots for accent links
    this.candidateStride = 1;
    this.candCount = 0;

    /* HUD (only when mounted into a wrapper element) */
    this.hud = null;
    this.hudCount = null;
    this.hudScene = null;
    this.tickButtons = [];

    /* Interaction state */
    this.pointer = { x: -1e5, y: -1e5, vx: 0, vy: 0, spawnAccum: 0 };
    this.shockwave = { x: 0, y: 0, radius: 0, maxRadius: 0, strength: 0 };
    this.particles = Array.from({ length: 64 }, () => ({
      active: false,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      life: 0,
      maxLife: 1,
      size: 1.5,
    }));
    this.particleIndex = 0;

    /* Timing / lifecycle */
    this.time = 0;
    this.raf = 0;
    this.autoTimer = null;
    this.visible = true;
    this.destroyed = false;
    this.colors = { ink: '#0a0a0a', accent: '#0a0a0a' };
    this.selectSceneColor(this.current, true);

    this.reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.darkScheme = window.matchMedia('(prefers-color-scheme: dark)');

    this._tick = this.tick.bind(this);
    this._onPointerMove = this.onPointerMove.bind(this);
    this._onPointerDown = this.onPointerDown.bind(this);
    this._onPointerLeave = this.onPointerLeave.bind(this);
    this._onResize = () => this.resize();
    this._onMotionPreference = () => this.onMotionPreferenceChange();
    this._onDocumentVisibility = () => this.onDocumentVisibilityChange();
    this._onSchemeChange = () => {
      this.refreshColors();
      if (!this.raf) this.draw();
    };
    this._onThemeMutation = () => {
      this.refreshColors();
      if (!this.raf) this.draw();
    };
    this._onWindowResize = () => this.resize();
    this._onPageHide = () => {
      this.stop();
      this.stopAuto();
    };

    if (this.hudEnabled && !(target instanceof HTMLCanvasElement)) this.buildHud();

    this.refreshColors();
    this.bindEvents();
    this.observe();
    this.resize();

    /* Always paint one frame immediately so a background tab is never blank. */
    this.draw();
    if (!this.paused && !this.reduced.matches && !document.hidden) {
      this.startAuto();
      this.start();
    }
  }

  /* ------------------------------ Public API ------------------------------ */

  /** Re-read colours from CSS after a theme change. */
  refreshColors(): void {
    const canvasColor = getComputedStyle(this.canvas).color;
    this.colors.ink = this.color ?? (canvasColor || '#0a0a0a');

    if (this.scenePalette) return;
    const rootStyle = getComputedStyle(this.root);
    let accent =
      rootStyle.getPropertyValue('--dot-accent').trim() ||
      rootStyle.getPropertyValue('--theme-dot-accent').trim();

    if (!accent) {
      const htmlStyle = getComputedStyle(document.documentElement);
      accent =
        htmlStyle.getPropertyValue('--theme-dot-accent').trim() ||
        htmlStyle.getPropertyValue('--dot-accent').trim();
    }

    /* No accent variable → monochrome, exactly like the reference page. */
    this.colors.accent = accent || this.colors.ink;
  }

  /** 覆盖点色；传 undefined 恢复从容器 color 读取。 */
  setColor(color?: string): void {
    const next = color ?? null;
    if (next === this.color) return;
    this.color = next;
    this.refreshColors();
    if (!this.raf) this.draw();
  }

  /** 明暗主题切换时立即更新当前场景，避免旧配色与新底色混用。 */
  setScenePalette(palette?: LogoDotsScenePalette): void {
    if (this.scenePalette === palette) return;
    this.scenePalette = palette;
    this.colorTransition = null;
    this.selectSceneColor(this.current, true);
    this.refreshColors();
    if (!this.raf) this.draw();
  }

  private selectSceneColor(index: number, instant: boolean): void {
    if (!this.scenePalette) return;
    const color = SCENE_DEFS[index].colors[this.scenePalette];
    const target = Number.parseInt(color.slice(1), 16);
    if (instant || this.sceneColor === target) {
      this.sceneColor = target;
      this.colors.accent = color;
      this.colorTransition = null;
    } else {
      this.colorTransition = { from: this.sceneColor, to: target, elapsed: 0 };
    }
  }

  private advanceSceneColor(elapsed: number): void {
    const transition = this.colorTransition;
    if (!transition) return;
    transition.elapsed += elapsed;
    const progress = Math.min(1, transition.elapsed / COLOR_TRANSITION_MS);
    const eased = progress * progress * (3 - 2 * progress);
    this.sceneColor = mixRgb(transition.from, transition.to, eased);
    this.colors.accent = `#${this.sceneColor.toString(16).padStart(6, '0')}`;
    if (progress === 1) this.colorTransition = null;
  }

  private get artworkOpacity(): number {
    // 场景色板直接使用实色，不靠透明度叠加颜色。
    if (this.scenePalette) return 1;
    return this.compact ? 0.4 : 0.62;
  }

  /** 设置弹窗遮挡主页时暂停逐帧绘制、轮播与指针采样；恢复后继续。 */
  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.stop();
      this.stopAuto();
      return;
    }
    if (this.visible && !document.hidden && !this.reduced.matches) {
      this.startAuto();
      this.start();
    }
  }

  /** Switch scene as a user action: explosion + shockwave, resets the 5.2s timer. */
  setScene(index: number, origin?: Vec2): void {
    if (this.reduced.matches) {
      this.stopAuto();
      this.applyScene(index, true);
      this.draw();
      return;
    }
    this.stopAuto();
    const ox = origin ? origin.x : this.center.x;
    const oy = origin ? origin.y : this.center.y;
    this.applyScene(index, false, ox, oy);
    this.startAuto();
    this.start();
  }

  next(): void {
    this.setScene(this.current + 1);
  }

  prev(): void {
    this.setScene(this.current - 1);
  }

  /** Click-like explosion that re-forms the current scene around (x, y). */
  explode(x = this.center.x, y = this.center.y): void {
    if (this.reduced.matches) return;
    for (let i = 0; i < 10; i++) this.spawnParticle(x, y, 0, 0, true);
    this.setScene(this.current, { x, y });
  }

  /** Enable / disable the 5.2s auto-rotation. */
  setAutoplay(on: boolean): void {
    this.autoplay = Boolean(on);
    if (this.autoplay) this.startAuto();
    else this.stopAuto();
  }

  /** Switch quality at runtime: 'high' (default) or 'lite' (coarser grid, lower DPR). */
  setQuality(quality: LogoDotsQuality): void {
    if (quality === this.quality) return;
    this.quality = quality;
    this.resize();
  }

  /** 按当前内容区更新坐标、画布和粒子状态。 */
  resize(): void {
    if (this.destroyed) return;
    const rect = this.viewport.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;

    const v = rect.width;
    const j = rect.height;
    const lite = this.quality === 'lite';
    const compact = v < 1024;

    this.artwork = getReferenceArtwork(this.quality);
    this.w = v;
    this.h = j;
    this.compact = compact;

    // 窄窗口随可用宽度放大，跨过紧凑布局阈值时造型宽度连续。
    const width = Math.min(0.94 * v, Math.max(740, 0.63 * v), this.artworkMaxWidth);
    const height = Math.min(
      compact ? 0.65 * j : 0.84 * j,
      0.78 * width,
      this.artworkMaxHeight,
      this.artworkMaxHeightRatio === null ? j : j * this.artworkMaxHeightRatio,
    );
    this.artworkWidth = Math.min(v, Math.max(1, Math.round(width)));
    this.artworkHeight = Math.min(j, Math.max(1, Math.round(height)));

    /* 每个场景按自己的纵横比适配造型框。位置和点径共用投影比例。 */
    this.sceneScales = SCENE_DEFS.map((scene, index) =>
      fitBox(scene.box, this.artworkWidth, this.artworkHeight).scale / this.artwork.scenes[index].scale,
    );
    this.offsetX = (v - this.artworkWidth) * 0.5;
    this.offsetY =
      this.artworkCenterY !== null
        ? Math.max(0, Math.min(j - this.artworkHeight, j * this.artworkCenterY - this.artworkHeight / 2))
        : (j - this.artworkHeight) * 0.48;
    this.center = { x: this.offsetX + this.artworkWidth / 2, y: this.offsetY + this.artworkHeight / 2 };

    /* 交互作用范围与浮尘半径取内容区参数，主体点径随参考点阵缩放。 */
    const baseFit = fitBox(VIEW_BOX, this.artworkWidth, this.artworkHeight);
    const base = getParams(VIEW_BOX.width * baseFit.scale);
    const spacingScale = lite ? LITE_SPACING_SCALE : 1;
    this.params = {
      ...base,
      spacing: base.spacing * (compact ? 1.04 : 1) * spacingScale,
      dotRadius: (compact ? 0.95 * base.dotRadius : 0.16 * base.spacing) * DOT_RADIUS_SCALE * spacingScale,
    };
    this.resizeCanvas(lite);
    this.layoutDots();

    /* On resize the reference snaps back to the current scene instantly. */
    this.shockwave.strength = 0;
    this.pointer.vx = 0;
    this.pointer.vy = 0;
    this.applyScene(this.current, true);
    this.draw();

    if (!this.reduced.matches && this.visible && !document.hidden) this.start();
  }

  private layoutDots(): void {
    const f = this.artwork.slotCount;
    const total = f + AMBIENT_COUNT;
    if (this.total !== total) {
      this.f = f;
      this.total = total;
      this.dots = Array.from({ length: total }, (_, i) => ({
        homeX: 0, homeY: 0, x: 0, y: 0, vx: 0, vy: 0,
        visible: i >= f, ambient: i >= f, alpha: 0, lit: 0, seed: 0, radius: 0,
        spring: i < f ? 0.026 + ((i % 7) * 0.03) / 6 : 0.0195,
      }));
      this.px = new Float32Array(total);
      this.py = new Float32Array(total);
      this.pr = new Float32Array(total);
      this.candidateStride = Math.max(1, Math.floor(f / 36));
    }

    if (this.decorations && this.dustElements.length === 0) {
      this.dustElements = Array.from({ length: AMBIENT_COUNT }, () => ({
        circle: document.createElementNS(SVG_NS, 'circle'), paintKey: '',
      }));
      this.decorations.append(...this.dustElements.map(({ circle }) => circle));
    }

    /* 浮尘沿黄金角螺旋排布并绕回视口内，缩放时重新定位同一组浮尘。 */
    const { w, h } = this;
    const spread = Math.hypot(w, h) * 0.52;
    for (let r = 0; r < AMBIENT_COUNT; r++) {
      const radius = Math.sqrt((r + 0.5) / AMBIENT_COUNT) * spread;
      const angle = r * GOLDEN_ANGLE;
      const x = (((0.5 * w + Math.cos(angle) * radius) % w) + w) % w;
      const y = (((0.5 * h + Math.sin(angle) * radius) % h) + h) % h;
      const dot = this.dots[f + r];
      dot.homeX = x;
      dot.homeY = y;
      dot.x = x;
      dot.y = y;
      dot.vx = 0;
      dot.vy = 0;
      dot.alpha = 0.08;
      dot.lit = 0;
      dot.seed = hashAngle(x, y);
      dot.radius = 0.85 * this.params.dotRadius;
    }
  }

  private resizeCanvas(lite: boolean): void {
    let bounds = { x: 0, y: 0, width: this.w, height: this.h };
    if (this.decorations) {
      // 为涡流和爆散留出边距，同时让画布面积在造型达到上限后固定下来。
      const padding = Math.ceil(20 * this.params.spacing);
      const x = Math.max(0, Math.floor(this.offsetX - padding));
      const y = Math.max(0, Math.floor(this.offsetY - padding));
      const width = Math.min(this.w, Math.ceil(this.offsetX + this.artworkWidth + padding)) - x;
      const height = Math.min(this.h, Math.ceil(this.offsetY + this.artworkHeight + padding)) - y;
      bounds = { x, y, width, height };
      Object.assign(this.canvas.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
    }
    this.canvasBounds = bounds;

    const maxDpr = this.decorations ? 1 : lite ? 1.25 : 2;
    const pixelBudget = lite ? this.pixelBudget * 0.6 : this.pixelBudget;
    const budgetDpr = Math.sqrt(pixelBudget / Math.max(1, bounds.width * bounds.height));
    const deviceDpr = window.devicePixelRatio || 1;
    this.dpr = Math.max(0.35, Math.min(deviceDpr, maxDpr, budgetDpr));
    // 像素尺寸未变时不重写 canvas.width/height：Chromium 会无条件重分配整张后备缓冲，拖拉面板时导致掉帧。
    const nextWidth = Math.max(1, Math.round(bounds.width * this.dpr));
    const nextHeight = Math.max(1, Math.round(bounds.height * this.dpr));
    if (this.canvas.width !== nextWidth) this.canvas.width = nextWidth;
    if (this.canvas.height !== nextHeight) this.canvas.height = nextHeight;

    const viewportPixels = this.w * this.h * deviceDpr ** 2;
    this.frameInterval = this.decorations && viewportPixels > LARGE_VIEWPORT_PIXELS ? SOFTWARE_FRAME_INTERVAL : 0;
    this.lastPaintAt = null;
    this.nextPaintAt = 0;
  }

  /** Stop and release every listener / observer / timer. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stop();
    this.stopAuto();

    window.removeEventListener('pointermove', this._onPointerMove);
    window.removeEventListener('pointerdown', this._onPointerDown);
    document.removeEventListener('pointerleave', this._onPointerLeave);
    document.removeEventListener('visibilitychange', this._onDocumentVisibility);
    window.removeEventListener('pagehide', this._onPageHide);
    window.removeEventListener('resize', this._onWindowResize);

    this.reduced.removeEventListener('change', this._onMotionPreference);
    this.darkScheme.removeEventListener('change', this._onSchemeChange);
    if (this.resizeObserver) this.resizeObserver.disconnect();
    if (this.intersectionObserver) this.intersectionObserver.disconnect();
    if (this.mutationObserver) this.mutationObserver.disconnect();

    if (this.createdCanvas && this.canvas.parentElement) {
      this.canvas.parentElement.removeChild(this.canvas);
    }
    this.decorations?.remove();
    if (this.createdHud && this.hud && this.hud.parentElement) {
      this.hud.parentElement.removeChild(this.hud);
    }
  }

  /* --------------------------------- HUD ----------------------------------- */

  buildHud(): void {
    const hud = document.createElement('div');
    hud.className = 'logo-dots-hud text-xs';
    hud.setAttribute('data-dot-hud', '');
    hud.setAttribute('aria-hidden', 'true');

    const labelBtn = document.createElement('button');
    labelBtn.type = 'button';
    labelBtn.tabIndex = -1;
    labelBtn.className = 'logo-dots-hud__label';

    const count = document.createElement('span');
    count.className = 'logo-dots-hud__count';
    const sep = document.createElement('span');
    sep.className = 'logo-dots-hud__sep';
    sep.textContent = '·';
    const scene = document.createElement('span');
    scene.className = 'logo-dots-hud__scene';
    labelBtn.append(count, sep, scene);
    labelBtn.addEventListener('click', () => this.setScene(this.current + 1));

    const ticks = document.createElement('div');
    ticks.className = 'logo-dots-hud__ticks';

    this.tickButtons = SCENE_LABELS.map((label, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.tabIndex = -1;
      btn.className = 'logo-dots-hud__tick';
      btn.setAttribute('aria-label', label);
      btn.setAttribute('aria-current', 'false');

      const bar = document.createElement('span');
      bar.className = 'logo-dots-hud__tick-bar';
      btn.appendChild(bar);

      /* Hovering a tick with the mouse switches scene immediately (reference). */
      btn.addEventListener('pointerenter', (e) => {
        if (e.pointerType === 'mouse' && i !== this.current) this.setScene(i);
      });
      btn.addEventListener('click', () => this.setScene(i));

      ticks.appendChild(btn);
      return btn;
    });

    hud.append(labelBtn, ticks);
    this.root.appendChild(hud);

    this.hud = hud;
    this.hudCount = count;
    this.hudScene = scene;
    this.createdHud = true;
    this.updateHud();
  }

  updateHud(): void {
    if (!this.hud || !this.hudCount || !this.hudScene) return;
    const total = this.scenesCount();
    const pad = (n: number) => String(n).padStart(2, '0');
    this.hudCount.textContent = `${pad(this.current + 1)} / ${pad(total)}`;
    this.hudScene.textContent = SCENE_LABELS[this.current];
    for (let i = 0; i < this.tickButtons.length; i++) {
      this.tickButtons[i].setAttribute('aria-current', i === this.current ? 'true' : 'false');
    }
  }

  scenesCount(): number {
    return SCENE_DEFS.length;
  }

  /* ------------------------------ Scene logic ------------------------------ */

  /**
   * Apply a scene to the dot field.
   * instant=true  → snap dots to homes (initial / resize / reduced motion)
   * instant=false → give every icon dot an outward + swirled impulse from
   *                 (originX, originY), set bright start opacity and launch the
   *                 expanding shockwave; springs pull the dots into the new scene.
   */
  applyScene(index: number, instant = false, originX = this.center.x, originY = this.center.y): void {
    const count = SCENE_DEFS.length;
    const next = ((index % count) + count) % count;
    if (next !== this.current) this.sceneStartedAt = this.time;
    if (next !== this.current || this.reduced.matches) this.selectSceneColor(next, instant || this.reduced.matches);
    this.current = next;
    this.updateHud();

    const f = this.f;
    if (f === 0) return;

    const target = this.artwork.scenes[next].dots;
    const scale = this.sceneScales[next];
    const radius = this.artwork.dotRadius * scale;
    const baseAlpha = this.artworkOpacity;
    const startAlpha = this.compact && !this.scenePalette ? 0.7 : 1;

    if (!instant) {
      const spacing = this.params.spacing;
      this.shockwave.x = originX;
      this.shockwave.y = originY;
      this.shockwave.radius = 2 * spacing;
      this.shockwave.maxRadius = 0.72 * Math.hypot(this.w, this.h);
      this.shockwave.strength = 0.88;
    }

    const reach = Math.max(this.artworkWidth, this.artworkHeight) * 0.5;
    const burst = this.params.burst;

    for (let i = 0; i < f; i++) {
      const dot = this.dots[i];
      const t = target[i];
      dot.homeX = this.center.x + t.x * scale;
      dot.homeY = this.center.y + t.y * scale;
      dot.visible = t.visible;
      dot.radius = radius * t.weight;
      dot.seed = t.seed;

      if (instant) {
        dot.x = dot.homeX;
        dot.y = dot.homeY;
        dot.vx = 0;
        dot.vy = 0;
        dot.alpha = t.visible ? baseAlpha : 0;
        dot.lit = 0;
        continue;
      }

      const dx = dot.x - originX;
      const dy = dot.y - originY;
      const dist = Math.hypot(dx, dy);
      const angle = dist > 0.001 ? Math.atan2(dy, dx) : (i / f) * TAU;
      // 远端点击依然触发爆散，主体的飞散距离受画布边距约束。
      const distance = this.decorations ? Math.min(dist / reach, 2) : dist / reach;
      const power = burst * (0.58 + 0.78 * distance);
      const swirl = angle + 0.22;

      dot.vx += Math.cos(swirl) * power;
      dot.vy += Math.sin(swirl) * power;
      dot.alpha = startAlpha;
    }
  }

  /* ------------------------------- Particles ------------------------------- */

  /** Spawn one pool particle (pointer trail or click ring). */
  spawnParticle(x: number, y: number, vx: number, vy: number, click = false): void {
    if (this.reduced.matches) return;
    const idx = (this.particleIndex = (this.particleIndex + 1) % this.particles.length);
    const p = this.particles[idx];
    const spread = click ? 18 : 6;
    const angle = (idx * GOLDEN_ANGLE) % TAU;

    p.active = true;
    p.x = x + Math.cos(angle) * spread * 0.5;
    p.y = y + Math.sin(angle) * spread * 0.5;
    p.vx = 0.28 * vx + Math.cos(angle) * (click ? 4.5 : 1.1);
    p.vy = 0.28 * vy + Math.sin(angle) * (click ? 4.5 : 1.1);
    p.life = 0;
    p.maxLife = click ? 46 + (idx % 18) : 34 + (idx % 16);
    p.size = this.params.dotRadius * (0.75 + (idx % 4) * 0.18);
  }

  /* -------------------------------- Events --------------------------------- */

  bindEvents(): void {
    window.addEventListener('pointermove', this._onPointerMove, { passive: true });
    window.addEventListener('pointerdown', this._onPointerDown, { passive: true });
    document.addEventListener('pointerleave', this._onPointerLeave);
    document.addEventListener('visibilitychange', this._onDocumentVisibility);
    window.addEventListener('pagehide', this._onPageHide);
  }

  /** 从容器坐标读取指针位置，局部画布也能响应内容区边缘的移动。 */
  onPointerMove(e: PointerEvent): void {
    if (this.destroyed || this.paused) return;
    const rect = this.viewport.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const P = this.pointer;

    if (x < 0 || x > rect.width || y < 0 || y > rect.height) {
      P.x = -1e5;
      P.y = -1e5;
      return;
    }

    if (P.x > -1e4) {
      P.vx = x - P.x;
      P.vy = y - P.y;
      const dist = Math.hypot(P.vx, P.vy);
      P.spawnAccum += dist;
      if (P.spawnAccum >= 18) {
        P.spawnAccum = 0;
        this.spawnParticle(x, y, P.vx, P.vy, false);
      }
    }

    P.x = x;
    P.y = y;
    if (!this.reduced.matches) this.start();
  }

  /**
   * Pointer down inside the viewport (and not on a button / link / HUD):
   * 10 click ring particles + explode into the next scene around the click.
   */
  onPointerDown(e: PointerEvent): void {
    if (this.destroyed || this.paused || !this.visible || this.reduced.matches) return;

    const target = e.target;
    if (target instanceof Element && target.closest(IGNORE_POINTER_TARGETS)) return;

    const rect = this.viewport.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x < 0 || x > rect.width || y < 0 || y > rect.height) return;

    for (let i = 0; i < 10; i++) this.spawnParticle(x, y, 0, 0, true);
    this.setScene(this.current + 1, { x, y });
  }

  onPointerLeave(): void {
    if (this.destroyed) return;
    const P = this.pointer;
    P.x = -1e5;
    P.y = -1e5;
    P.vx = 0;
    P.vy = 0;
    if (!this.reduced.matches) this.start();
  }

  observe(): void {
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(this._onResize);
      this.resizeObserver.observe(this.viewport);
    } else {
      window.addEventListener('resize', this._onWindowResize);
    }

    if (typeof IntersectionObserver !== 'undefined') {
      this.intersectionObserver = new IntersectionObserver(
        ([entry]) => {
          this.visible = entry.isIntersecting;
          this.onVisibilityChange();
        },
        { threshold: 0 }
      );
      this.intersectionObserver.observe(this.viewport);
    }

    /* Theme changes in the host page (class / style / data attributes). */
    if (typeof MutationObserver !== 'undefined') {
      this.mutationObserver = new MutationObserver(this._onThemeMutation);
      this.mutationObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-site-theme'],
      });
    }

    this.reduced.addEventListener('change', this._onMotionPreference);
    this.darkScheme.addEventListener('change', this._onSchemeChange);
  }

  /** Pause when offscreen; resume auto-rotation + loop when it scrolls back in. */
  onVisibilityChange(): void {
    if (this.visible) {
      if (this.reduced.matches) {
        this.draw();
      } else if (!document.hidden) {
        this.startAuto();
        this.start();
      }
      return;
    }

    this.stop();
    this.stopAuto();
    this.shockwave.strength = 0;
    this.particles.forEach((p) => (p.active = false));
    this.applyScene(this.current, true);
    this.draw();
  }

  onDocumentVisibilityChange(): void {
    if (document.hidden) {
      this.stop();
      this.stopAuto();
      return;
    }
    if (!this.visible) return;
    if (this.reduced.matches) {
      this.draw();
    } else {
      this.startAuto();
      this.start();
    }
  }

  onMotionPreferenceChange(): void {
    if (this.reduced.matches) {
      this.stop();
      this.stopAuto();
      this.shockwave.strength = 0;
      this.particles.forEach((p) => (p.active = false));
      this.applyScene(this.current, true);
      this.draw();
    } else if (this.visible && !document.hidden) {
      this.startAuto();
      this.start();
    }
  }

  /* ------------------------------ Auto rotation ---------------------------- */

  startAuto(): void {
    if (
      this.autoTimer ||
      !this.autoplay ||
      this.paused ||
      this.reduced.matches ||
      this.scenesCount() < 2 ||
      !this.visible ||
      document.hidden
    ) {
      return;
    }
    this.autoTimer = setInterval(() => {
      /* Automatic rotation keeps its steady 5.2s cadence. */
      if (this.destroyed || this.paused || this.reduced.matches) return;
      this.applyScene(this.current + 1, false, this.center.x, this.center.y);
      this.start();
    }, AUTO_MS);
  }

  stopAuto(): void {
    if (this.autoTimer) clearInterval(this.autoTimer);
    this.autoTimer = null;
  }

  /* ------------------------------ Render loop ------------------------------ */

  start(): void {
    if (this.raf || this.destroyed || this.paused || this.reduced.matches || !this.visible || document.hidden) {
      return;
    }
    this.raf = requestAnimationFrame(this._tick);
  }

  stop(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.lastPaintAt = null;
    this.nextPaintAt = 0;
  }

  tick(ts: number): void {
    this.raf = 0;
    if (this.destroyed || this.paused || this.reduced.matches || !this.visible || document.hidden) return;
    if (ts + 1 >= this.nextPaintAt) {
      const elapsed = this.lastPaintAt === null ? 0 : ts - this.lastPaintAt;
      let steps = 1;
      if (this.frameInterval) {
        // 绘制限频后仍按接近 60 Hz 的速率推进物理，避免爆散和拖尾变慢。
        steps = Math.max(1, Math.min(3, Math.round(elapsed / SIMULATION_STEP_MS)));
        this.nextPaintAt = this.lastPaintAt === null
          ? ts + this.frameInterval
          : Math.max(this.nextPaintAt + this.frameInterval, ts + this.frameInterval / 2);
      }
      this.lastPaintAt = ts;
      this.time = ts / 1000;
      this.advanceSceneColor(elapsed);
      this.draw(steps);
    }
    this.raf = requestAnimationFrame(this._tick);
  }

  /* ------------------------------- The frame ------------------------------- */

  draw(steps = 1): void {
    const ctx = this.ctx;
    const { w: v, h: j, dpr, compact, params, center, pointer: P, shockwave: SW } = this;
    if (v < 1 || j < 1 || !this.f) return;

    const { x, y, width, height } = this.canvasBounds;
    const time = this.time;
    const { idle: idleType, breatheScale } = SCENE_DEFS[this.current];
    const breath = breatheScale === undefined ? 0 : Math.sin((time - this.sceneStartedAt) * TAU / BREATH_CYCLE_SECONDS);
    const spacing = params.spacing;
    const dots = this.dots;
    const total = this.total;
    const px = this.px;
    const py = this.py;
    const pr = this.pr;
    const bucketLists = this.bucketLists;
    const dustBucketLists = this.dustBucketLists;
    const buckets = this.bucketCounts;
    const candidates = this.candidates;

    ctx.setTransform(dpr, 0, 0, dpr, -x * dpr, -y * dpr);
    ctx.clearRect(x, y, this.canvas.width / dpr, this.canvas.height / dpr);

    buckets.fill(0);
    for (let l = 1; l <= 20; l++) {
      bucketLists[l].length = 0;
      dustBucketLists[l].length = 0;
    }
    this.candCount = 0;

    /* Pointer velocity decays each frame; speed after decay drives the push. */
    const pointerDecay = 0.85 ** steps;
    P.vx *= pointerDecay;
    P.vy *= pointerDecay;
    const pointerSpeed = Math.hypot(P.vx, P.vy);

    /* Shockwave ring expands and fades. Its band is 8 grid spacings thick. */
    if (SW.strength > 0.01) {
      SW.radius += 1.4 * spacing * steps;
      SW.strength *= 0.94 ** steps;
      if (SW.radius > SW.maxRadius || SW.strength <= 0.01) SW.strength = 0;
    }
    const shockActive = SW.strength > 0;
    const band = 8 * spacing;
    const shockOuter = SW.radius + band;
    const shockInner = Math.max(0, SW.radius - band);
    const shockOuter2 = shockOuter * shockOuter;
    const shockInner2 = shockInner * shockInner;
    const shockStrength = Math.min(SW.strength, 1);

    /* Idle motion only runs while the effect is on-screen and motion is allowed. */
    const animate = this.visible && !this.reduced.matches;

    /* Pointer field: a vortex/ripple ring around the pointer. */
    const fieldRadius = 0.85 * params.influence;
    const fieldR2 = fieldRadius * fieldRadius;
    const idleAmp = 0.58 * spacing;
    const edgeFadeDistance = 3 * this.artwork.spacing * this.sceneScales[this.current];
    const opaqueScene = Boolean(this.scenePalette);
    const artworkOpacity = this.artworkOpacity;
    const maxAlpha = compact && !this.scenePalette ? 0.8 : 1;
    const ambientBase = 0.1;
    const opacityEase = 1 - 0.82 ** steps;

    /* -------- 1. Physics targets, idle motion, opacity and buckets -------- */
    for (let i = 0; i < total; i++) {
      const dot = dots[i];

      /* 场景点色不透明：隐藏槽位直接不绘制；原有淡出槽位只用于非场景色板。 */
      if (opaqueScene && !dot.ambient && !dot.visible) continue;

      /* Invisible duplicate slots that have fully faded out cost nothing. */
      if (!dot.visible && dot.alpha <= 0.002) continue;

      /* Vortex field displacement around the pointer. */
      let ix = 0;
      let iy = 0;
      let ii = 0;
      const hx = dot.homeX - P.x;
      const hy = dot.homeY - P.y;
      const hd2 = hx * hx + hy * hy;

      if (hd2 < fieldR2 && hd2 > 0.01) {
        const hd = Math.sqrt(hd2);
        const t = 1 - hd / fieldRadius;
        const r = t * t;
        const wave = Math.sin(0.085 * hd - 6.5 * time + (dot.seed % 1.2));
        const nx = hx / hd;
        const ny = hy / hd;
        const radial = r * spacing * 1.65 * wave;
        const vpush =
          pointerSpeed > 0.15 ? r * Math.min(2.2 * spacing, 0.55 * pointerSpeed) : 0;
        const vx = vpush ? (P.vx / pointerSpeed) * vpush : 0;
        const vy = vpush ? (P.vy / pointerSpeed) * vpush : 0;

        ix = nx * radial - ny * r * spacing * 0.65 + vx;
        iy = ny * radial + nx * r * spacing * 0.65 + vy;
        ii = Math.min(1, r * (0.65 + 0.55 * Math.max(0, wave)));
      }

      /* Expanding shockwave ring displacement. */
      let lx = 0;
      let ly = 0;
      let li = 0;
      if (shockActive) {
        const sx = dot.homeX - SW.x;
        const sy = dot.homeY - SW.y;
        const sd2 = sx * sx + sy * sy;
        if (sd2 < shockOuter2 && sd2 > shockInner2 && sd2 > 0) {
          const sd = Math.sqrt(sd2);
          const delta = Math.abs(sd - SW.radius);
          if (delta < band) {
            const g = 1 - delta / band;
            const h = g * g * shockStrength;
            const factor = (h * band * 0.28) / sd;
            lx = sx * factor;
            ly = sy * factor;
            li = h;
          }
        }
      }

      const targetX = dot.homeX + ix + lx;
      const targetY = dot.homeY + iy + ly;
      const litTarget = Math.min(1, ii + 0.85 * li);

      const baseAlpha = dot.ambient ? ambientBase : artworkOpacity;
      const targetAlpha = dot.visible ? baseAlpha + (maxAlpha - baseAlpha) * litTarget : 0;

      /* Per-dot spring (7 stiffness groups) with damping. */
      for (let step = 0; step < steps; step++) {
        if (dot.vx === 0 && dot.vy === 0 && dot.x === targetX && dot.y === targetY) break;
        dot.vx = (dot.vx + (targetX - dot.x) * dot.spring) * 0.86;
        dot.vy = (dot.vy + (targetY - dot.y) * dot.spring) * 0.86;
        dot.x += dot.vx;
        dot.y += dot.vy;

        if (
          Math.abs(targetX - dot.x) < 0.04 &&
          Math.abs(targetY - dot.y) < 0.04 &&
          dot.vx * dot.vx + dot.vy * dot.vy < 0.0016
        ) {
          dot.x = targetX;
          dot.y = targetY;
          dot.vx = 0;
          dot.vy = 0;
        }
      }

      dot.alpha = approach(dot.alpha, targetAlpha, opacityEase, 0.002);
      const litGoal = dot.visible ? litTarget : 0;
      dot.lit = approach(dot.lit, litGoal, opacityEase, 0.002);

      if (dot.alpha <= 0) continue;

      /* 软件合成时浮尘在静置时保持原位，指针和冲击波仍会驱动它。 */
      let sx = dot.x;
      let sy = dot.y;
      let alpha = dot.alpha;
      if (animate && !(this.decorations && dot.ambient)) {
        if (dot.ambient) {
          const amp = 1.3 * idleAmp;
          const seed = dot.seed;
          sx += 0.25 * amp * Math.sin(1.7 * time + seed);
          sy += 0.25 * amp * Math.cos(1.3 * time + seed);
          alpha *= 1 + 0.45 * Math.sin(2 * time + seed);
        } else {
          switch (idleType) {
            case 'breathe': {
              const dx = dot.homeX - center.x;
              const dy = dot.homeY - center.y;
              if (breatheScale !== undefined) {
                const expansion = breatheScale * breath;
                sx += dx * expansion;
                sy += dy * expansion;
                alpha *= 1 + 0.16 * breath;
                break;
              }
              const dist = Math.hypot(dx, dy);
              const wave = Math.sin(1.1 * time - 0.02 * dist);
              if (dist > 0.001) {
                sx += (dx / dist) * idleAmp * wave;
                sy += (dy / dist) * idleAmp * wave;
              }
              alpha *= 1 + 0.2 * wave;
              break;
            }
            case 'bob': {
              sy += idleAmp * Math.sin(1.3 * time + 0.02 * (dot.homeX - center.x));
              break;
            }
            case 'shimmer': {
              const dx = dot.homeX - center.x;
              const dy = dot.homeY - center.y;
              const wave = Math.sin((dx + dy) * 0.02 - 1.5 * time);
              sx += 0.3 * idleAmp * wave;
              alpha *= 1 + 0.35 * wave;
              break;
            }
            case 'scan': {
              const sigma = Math.max(4 * idleAmp, 1);
              const rx = dot.homeX - ((0.3 * time) % 1) * (2 * center.x);
              const strip = Math.exp(-(rx * rx) / (2 * sigma * sigma));
              sy -= 1.5 * idleAmp * strip;
              alpha *= 1 + 1.2 * strip;
              break;
            }
            case 'bounce': {
              sy += 0.12 * (dot.homeY - center.y) * Math.sin(2.4 * time + 0.06 * dot.homeX);
              break;
            }
            case 'twinkle': {
              sx += 0.25 * idleAmp * Math.sin(1.7 * time + dot.seed);
              sy += 0.25 * idleAmp * Math.cos(1.3 * time + dot.seed);
              alpha *= 1 + 0.45 * Math.sin(2 * time + dot.seed);
              break;
            }
            default:
              break;
          }
        }
      }

      if (this.decorations && !dot.ambient) {
        const edge = Math.min(sx - x, sy - y, x + width - sx, y + height - sy);
        alpha *= Math.min(1, Math.max(0, edge / edgeFadeDistance));
      }
      /* 场景色板主体点统一不透明绘制（浮尘仍保持自身低透明度）。 */
      if (opaqueScene && !dot.ambient) alpha = 1;
      const bucket = alpha >= 1 ? 20 : Math.round(20 * alpha);
      if (bucket <= 0) continue;

      const radius = dot.radius * (1 + 0.65 * dot.lit);
      if (this.decorations && dot.ambient) {
        this.renderDust(this.dustElements[i - this.f], sx, sy, radius, bucket);
        continue;
      }
      px[i] = sx;
      py[i] = sy;
      pr[i] = radius;
      if (dot.ambient) {
        dustBucketLists[bucket].push(i);
      } else {
        buckets[bucket]++;
        bucketLists[bucket].push(i);
      }

      /* Desktop: collect a thinned subset of "hot" icon dots for linking. */
      if (
        !compact &&
        !dot.ambient &&
        dot.visible &&
        dot.lit > 0.38 &&
        this.candCount < candidates.length &&
        (this.candCount === 0 || i % this.candidateStride === 0)
      ) {
        candidates[this.candCount++] = i;
      }
    }

    /* -------- 2. Accent "energy net" between nearby hot dots (desktop) -------- */
    ctx.fillStyle = this.colors.ink;
    ctx.strokeStyle = this.colors.ink;

    if (this.candCount > 1) {
      const maxDist = 3.2 * spacing;
      const maxD2 = maxDist * maxDist;
      const minD2 = spacing * spacing;

      ctx.strokeStyle = this.colors.accent;
      ctx.lineWidth = 0.65;
      ctx.globalAlpha = 0.24;
      ctx.beginPath();

      for (let a = 0; a < this.candCount; a++) {
        const ia = candidates[a];
        const ax = px[ia];
        const ay = py[ia];
        let links = 0;
        for (let b = a + 1; b < this.candCount; b++) {
          const ib = candidates[b];
          const dx = ax - px[ib];
          const dy = ay - py[ib];
          const d2 = dx * dx + dy * dy;
          if (d2 <= maxD2 && d2 >= minD2) {
            ctx.moveTo(ax, ay);
            ctx.lineTo(px[ib], py[ib]);
            if (++links >= 2) break;
          }
        }
      }
      ctx.stroke();
    }

    /* -------- 3. Trail / click particles (drawn under the dots) -------- */
    // 场景色板下拖尾与点击爆散粒子固定使用基础墨色，不随场景切色。
    const particleColor = this.scenePalette ? this.colors.ink : this.colors.accent;
    ctx.fillStyle = particleColor;
    ctx.strokeStyle = particleColor;

    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      if (!p.active || p.life + steps >= p.maxLife) {
        p.active = false;
        const elements = this.particleElements[i];
        if (elements && !elements.group.hasAttribute('display')) elements.group.setAttribute('display', 'none');
        continue;
      }

      /* Drift toward the scene centre with a little swirl and growing pull. */
      for (let step = 0; step < steps; step++) {
        p.life++;
        const dx = center.x - p.x;
        const dy = center.y - p.y;
        const dist = Math.hypot(dx, dy) || 1;
        const pull = 0.14 + (p.life / p.maxLife) * 0.28;

        p.vx = (p.vx + (dx / dist) * pull - (dy / dist) * 0.04) * 0.96;
        p.vy = (p.vy + (dy / dist) * pull + (dx / dist) * 0.04) * 0.96;
        p.x += p.vx;
        p.y += p.vy;
      }

      const alpha = Math.sin((p.life / p.maxLife) * Math.PI) * (compact ? 0.35 : 0.72);
      if (this.decorations) {
        this.renderParticle(this.decorations, i, p, alpha);
        continue;
      }
      ctx.globalAlpha = alpha;
      ctx.lineWidth = 1.1 * p.size;

      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x - 2.2 * p.vx, p.y - 2.2 * p.vy);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, TAU);
      ctx.fill();
    }

    /* -------- 4. Dots: 20 quantised opacity buckets, batched paths -------- */
    // 先绘浮尘再绘主体；场景色板下浮尘与 SVG 路径一致，固定使用基础墨色。
    this.drawDotBuckets(dustBucketLists, true);
    this.drawDotBuckets(bucketLists, false);

    ctx.globalAlpha = 1;
  }

  private drawDotBuckets(lists: number[][], fixedInkInPalette: boolean): void {
    const ctx = this.ctx;
    const { px, py, pr } = this;
    for (let b = 1; b <= 20; b++) {
      const list = lists[b];
      if (list.length === 0) continue;

      const useAccent = fixedInkInPalette
        ? !this.scenePalette && b >= 8
        : Boolean(this.scenePalette) || b >= 8;
      ctx.fillStyle = useAccent ? this.colors.accent : this.colors.ink;
      ctx.globalAlpha = b / 20;
      ctx.beginPath();

      for (let q = 0; q < list.length; q++) {
        const i = list[q];
        const r = pr[i];
        ctx.moveTo(px[i] + r, py[i]);
        ctx.arc(px[i], py[i], r, 0, TAU);
      }
      ctx.fill();
    }
  }

  private renderDust(element: DustElement, x: number, y: number, radius: number, bucket: number): void {
    const cx = x.toFixed(1);
    const cy = y.toFixed(1);
    const r = radius.toFixed(2);
    // 静置浮尘使用固定点色，切幕时无需重绘整个内容区的 SVG。
    const fill = !this.scenePalette && bucket >= 8 ? this.colors.accent : this.colors.ink;
    const paintKey = `${cx} ${cy} ${r} ${bucket} ${fill}`;
    if (paintKey === element.paintKey) return;
    element.paintKey = paintKey;
    element.circle.setAttribute('cx', cx);
    element.circle.setAttribute('cy', cy);
    element.circle.setAttribute('r', r);
    element.circle.setAttribute('opacity', String(bucket / 20));
    element.circle.setAttribute('fill', fill);
  }

  private renderParticle(layer: SVGSVGElement, index: number, p: Particle, alpha: number): void {
    let elements = this.particleElements[index];
    if (!elements) {
      const group = document.createElementNS(SVG_NS, 'g');
      const tail = document.createElementNS(SVG_NS, 'line');
      const dot = document.createElementNS(SVG_NS, 'circle');
      tail.setAttribute('stroke', 'currentColor');
      dot.setAttribute('fill', 'currentColor');
      group.append(tail, dot);
      layer.insertBefore(group, this.dustElements[0]?.circle ?? null);
      elements = { group, tail, dot };
      this.particleElements[index] = elements;
    }
    elements.group.removeAttribute('display');
    elements.group.setAttribute('color', this.scenePalette ? this.colors.ink : this.colors.accent);
    elements.group.setAttribute('opacity', alpha.toFixed(3));
    elements.group.setAttribute('transform', `translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})`);
    elements.tail.setAttribute('x2', (-2.2 * p.vx).toFixed(1));
    elements.tail.setAttribute('y2', (-2.2 * p.vy).toFixed(1));
    elements.tail.setAttribute('stroke-width', (1.1 * p.size).toFixed(2));
    elements.dot.setAttribute('r', p.size.toFixed(2));
  }
}
