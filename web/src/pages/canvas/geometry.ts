/**
 * 画布几何：连线端点、吸附锚点、卡片避开已有元素的落点。
 *
 * 这些都是纯函数，和 React 无关；从 CanvasBoard.tsx 搬出来，
 * 让组件只关心交互，几何规则可以单独读、单独改。
 */
import type { CanvasDoc } from '../../lib/canvas-board';

export type Rect = { x: number; y: number; w: number; h: number };

/** 画布上所有会占位的元素：图片卡、便签、形状、链接卡 */
export const docRects = (doc: Pick<CanvasDoc, 'cards' | 'notes' | 'shapes' | 'links'>): Rect[] => [
  ...doc.cards,
  ...doc.notes,
  ...doc.shapes,
  ...doc.links,
];

/**
 * 找一块不压住已有元素的位置。
 * 之前只检查图片卡：便签/形状先放在中间时，新加的图片正好压上去，看着像「全叠在一起无法选择」。
 */
export function freeSpot(rects: Rect[], blockW: number, blockH: number, cx: number, cy: number, gap = 20) {
  let x = Math.round(cx - blockW / 2);
  let y = Math.round(cy - blockH / 2);
  const collide = () =>
    rects.some(
      (r) => x < r.x + r.w + gap && x + blockW + gap > r.x && y < r.y + r.h + gap && y + blockH + gap > r.y
    );
  for (let guard = 0; collide() && guard < 300; guard++) {
    x += blockW + gap * 2;
    if (guard % 4 === 3) {
      x = Math.round(cx - blockW / 2);
      y += blockH + gap * 2;
    }
  }
  return { x, y };
}

/** 节点边缘上朝向目标点的位置：连线从卡片边缘出发，不会穿过素材 */
export function edgeOf(r: Rect, toward: { x: number; y: number }) {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const sx = dx ? r.w / 2 / Math.abs(dx) : Infinity;
  const sy = dy ? r.h / 2 / Math.abs(dy) : Infinity;
  const s = Math.min(sx, sy);
  return { x: cx + dx * s, y: cy + dy * s };
}

/** 点是否落在某个节点上（带一点容差），连线用它在两端吸附 */
export function hitNode(rects: Rect[], p: { x: number; y: number }, pad = 12): Rect | null {
  for (let i = rects.length - 1; i >= 0; i--) {
    const r = rects[i];
    if (p.x >= r.x - pad && p.x <= r.x + r.w + pad && p.y >= r.y - pad && p.y <= r.y + r.h + pad) return r;
  }
  return null;
}

export type SnapAnchor = { x: number; y: number; rect: Rect };

/** 节点的 8 个吸附锚点：4 个角 + 4 条边的中点（中心不参与，避免线头缩在卡片里） */
export function anchorsOf(r: Rect): { x: number; y: number }[] {
  const mx = r.x + r.w / 2;
  const my = r.y + r.h / 2;
  return [
    { x: r.x, y: r.y },
    { x: mx, y: r.y },
    { x: r.x + r.w, y: r.y },
    { x: r.x + r.w, y: my },
    { x: r.x + r.w, y: r.y + r.h },
    { x: mx, y: r.y + r.h },
    { x: r.x, y: r.y + r.h },
    { x: r.x, y: my },
  ];
}

/**
 * 在阈值内找最近的角 / 边中点。
 * 连线起点只要靠近任意实体（图片卡、便签、形状、链接卡）的锚点，就直接吸上去，
 * 不再依赖「必须点进卡片里」，画出来的线头也整齐。
 */
export function snapAnchor(rects: Rect[], p: { x: number; y: number }, tol: number): SnapAnchor | null {
  let best: SnapAnchor | null = null;
  let bestDist = tol;
  for (const r of rects) {
    for (const a of anchorsOf(r)) {
      const d = Math.hypot(a.x - p.x, a.y - p.y);
      if (d <= bestDist) {
        bestDist = d;
        best = { x: a.x, y: a.y, rect: r };
      }
    }
  }
  return best;
}

/** 贝塞尔连线的控制点：按两点的主方向弯，读起来像 Figma 的连接线而不是一条呆板直线 */
export function curveOf(a: { x1: number; y1: number; x2: number; y2: number }) {
  const dx = a.x2 - a.x1;
  const dy = a.y2 - a.y1;
  if (Math.abs(dx) >= Math.abs(dy)) {
    const mx = a.x1 + dx / 2;
    return { c1x: mx, c1y: a.y1, c2x: mx, c2y: a.y2 };
  }
  const my = a.y1 + dy / 2;
  return { c1x: a.x1, c1y: my, c2x: a.x2, c2y: my };
}

/** 连线可选颜色 / 粗细（新线用当前选择，选中旧线时直接改那一条） */
export const ARROW_COLORS = ['#ff4d8d', '#7c6cf0', '#38c8ff', '#4cd964', '#ffcc00', '#8f8fab'];
export const ARROW_WIDTHS = [1, 2, 4];

/** 把常见视频站点的链接转成可嵌入地址；其他站点只显示链接卡 */
export function embedUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.hostname.includes('youtube.com') || u.hostname === 'youtu.be') {
      const id = u.searchParams.get('v') || u.pathname.split('/').filter(Boolean).pop() || '';
      return id ? `https://www.youtube.com/embed/${id}` : '';
    }
    if (u.hostname.includes('bilibili.com')) {
      const m = u.pathname.match(/\/video\/(BV[\w]+)/);
      return m ? `https://player.bilibili.com/player.html?bvid=${m[1]}` : '';
    }
    if (u.hostname.includes('vimeo.com')) {
      const id = u.pathname.split('/').filter(Boolean)[0] || '';
      return id ? `https://player.vimeo.com/video/${id}` : '';
    }
  } catch {
    return '';
  }
  return '';
}
