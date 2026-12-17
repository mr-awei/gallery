import { useCallback, useEffect, useRef } from 'react';

type Options = {
  /** 命中选择项的 CSS 选择器；元素需带 data-paint-id 或 data-image-id */
  selector: string;
  isSelected: (id: string) => boolean;
  apply: (ids: string[], select: boolean) => void;
  disabled?: boolean;
};

/** 指针移动时沿线补点，快速甩鼠标也不会漏掉中间划过的卡片 */
const SAMPLE_STEP = 8;
const DRAG_THRESHOLD = 5;

/**
 * 按住拖拽划过多个项目：划过的每一项都「选中」或「取消选择」，
 * 方向由按下的第一项当前状态决定（未选中→全选，已选中→全不选），松手前实时生效。
 * 单击不移动时完全交给原有 click 逻辑（打开/勾选），不干扰画框和原生拖拽。
 */
export function useDragPaint<T extends HTMLElement = HTMLDivElement>(options: Options) {
  const rootRef = useRef<T | null>(null);
  const optRef = useRef(options);
  optRef.current = options;
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      document.body.classList.remove('paint-selecting');
    };
  }, []);

  const onPointerDownCapture = useCallback((e: React.PointerEvent<T>) => {
    if (e.button !== 0 || !e.isPrimary || optRef.current.disabled) return;
    // 修饰键留给原生拖拽 / 其他扩展操作
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const root = rootRef.current;
    if (!root) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    // 按钮、输入框、复选框等交互控件不参与拖选，避免抢掉点击
    if (target.closest('button,a,input,textarea,select,label,[contenteditable="true"],.check-box,.list-check,.stack-badge')) return;
    const item = target.closest(optRef.current.selector) as HTMLElement | null;
    if (!item || !root.contains(item)) return;
    const startId = item.dataset.paintId ?? item.dataset.imageId;
    if (!startId) return;

    // 拖拽会触发原生 HTML5 拖拽（卡片本身 draggable），先挡掉
    const stopDrag = (ev: DragEvent) => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (g && !g.active) activate(g);
    };
    const stopSelect = (ev: Event) => ev.preventDefault();

    type Gesture = {
      pointerId: number;
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      active: boolean;
      select: boolean;
      seen: Set<string>;
      root: HTMLElement;
      mode: boolean;
    };

    let g: Gesture | null = null;
    cleanupRef.current?.();

    const applyHits = (x: number, y: number) => {
      if (!g) return;
      const dist = Math.hypot(x - g.lastX, y - g.lastY);
      const steps = Math.max(1, Math.ceil(dist / SAMPLE_STEP));
      const batch: string[] = [];
      const selector = optRef.current.selector;
      for (let i = 1; i <= steps; i += 1) {
        const px = g.lastX + ((x - g.lastX) * i) / steps;
        const py = g.lastY + ((y - g.lastY) * i) / steps;
        const hit = document.elementFromPoint(px, py)?.closest(selector) as HTMLElement | null;
        if (!hit || !g.root.contains(hit)) continue;
        const id = hit.dataset.paintId ?? hit.dataset.imageId;
        if (!id || g.seen.has(id)) continue;
        g.seen.add(id);
        batch.push(id);
      }
      g.lastX = x;
      g.lastY = y;
      if (batch.length) optRef.current.apply(batch, g.select);
    };

    const activate = (gesture: Gesture) => {
      if (gesture.active) return;
      gesture.active = true;
      document.body.classList.add('paint-selecting');
      gesture.seen.add(startId);
      optRef.current.apply([startId], gesture.mode);
    };

    const onMove = (ev: PointerEvent) => {
      if (!g || ev.pointerId !== g.pointerId) return;
      if (!g.active) {
        if (Math.hypot(ev.clientX - g.startX, ev.clientY - g.startY) < DRAG_THRESHOLD) return;
        activate(g);
      }
      ev.preventDefault();
      applyHits(ev.clientX, ev.clientY);
    };

    const finish = (ev: PointerEvent) => {
      if (!g || ev.pointerId !== g.pointerId) return;
      const wasActive = g.active;
      cleanup();
      if (!wasActive) return;
      // pointerup 之后浏览器仍会补发一次 click，挡住它，避免误开图片
      const stopClick = (ce: MouseEvent) => {
        ce.preventDefault();
        ce.stopImmediatePropagation();
      };
      window.addEventListener('click', stopClick, true);
      window.setTimeout(() => window.removeEventListener('click', stopClick, true), 0);
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
      window.removeEventListener('dragstart', stopDrag, true);
      document.removeEventListener('selectstart', stopSelect, true);
      document.body.classList.remove('paint-selecting');
      cleanupRef.current = null;
      g = null;
    };
    cleanupRef.current = cleanup;

    g = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      active: false,
      select: !optRef.current.isSelected(startId),
      seen: new Set<string>(),
      root,
      mode: !optRef.current.isSelected(startId),
    };

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
    window.addEventListener('dragstart', stopDrag, true);
    document.addEventListener('selectstart', stopSelect, true);
  }, []);

  return { rootRef, onPointerDownCapture };
}