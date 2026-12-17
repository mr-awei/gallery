/**
 * 无限画布（灵感板）。
 *
 * 设计取舍：
 * - 像 Figma 一样用「滚轮缩放 + 空格/中键平移」，默认左键拖背景是沿轨迹划过卡片连续选中/取消（不画选框），
 *   避免素材库用户习惯的「拖动空白 = 移动画布」误触把整板甩飞（工具栏提供手型模式）。
 * - 布局只存 id/位置/尺寸（localStorage，按资源库隔离），素材数据按 id 批量回查，
 *   图库里删掉的素材下次打开会自动剔除，不会留下打不开的空卡。
 * - 不清空数据库、不加表：热更包要求 schemaVersion 与安装的壳一致，加表就得强制换安装包。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, quiet } from '../api';
import type { ImageItem } from '../types';
import { confirmDialog, promptDialog } from '../components/Dialogs';
import { DEFAULT_FILTERS } from '../lib/route';
import {
  CARD_MAX_W,
  CARD_MIN_W,
  CARD_W,
  ZOOM_MAX,
  ZOOM_MIN,
  boundsOf,
  cardHeight,
  clamp,
  emptyDoc,
  loadBoardStore,
  makeBoardId,
  makeNodeId,
  nextBoardName,
  saveBoardStore,
  takeQueuedCanvasAdd,
  type CanvasCard,
  type CanvasDoc,
  type CanvasNote,
  type CanvasShape,
  type CanvasShapeKind,
  type CanvasStore,
  type CanvasView,
} from '../lib/canvas-board';
import { filesFromDrop } from '../lib/drop-files';
import { downloadBlob, exportCanvasPdf, exportCanvasPng, renderCanvasPreview } from '../lib/canvas-export';
import { IconDownload, IconLayers, IconMinus, IconPlus } from '../components/Icons';
import i18n from '../i18n';
import Arrows from './canvas/Arrows';
import CanvasPicker from './canvas/CanvasPicker';
import CanvasToolbar from './canvas/CanvasToolbar';
import StylePanel from './canvas/StylePanel';
import { ARROW_COLORS, ARROW_WIDTHS, docRects, edgeOf, freeSpot, hitNode, snapAnchor, type Rect, type SnapAnchor } from './canvas/geometry';
import { CardView, LinkView, NoteView, SHAPE_COLORS, ShapeView } from './canvas/views';

type Toast = (msg: string, kind?: 'info' | 'error') => void;

type DragState = { ids: Set<number>; dx: number; dy: number } | null;
type ResizeState = { id: number; w: number } | null;
/** 空白处按住拖拽：沿鼠标轨迹划过的卡片连续选中/取消，不再画选框 */

type Gesture =
  | { kind: 'pan'; startX: number; startY: number; viewX: number; viewY: number }
  | {
      kind: 'move';
      startX: number;
      startY: number;
      zoom: number;
      ids: number[];
      origin: Record<number, { x: number; y: number }>;
    }
  | { kind: 'resize'; startX: number; zoom: number; id: number; w: number; ratio: number }
  | {
      kind: 'paint';
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      base: Set<number>;
      working: Set<number>;
      visited: Set<number>;
      mode: boolean | null;
    };

export default function CanvasBoard({
  onToast,
  onOpen,
}: {
  onToast: Toast;
  onOpen: (item: ImageItem, pool: ImageItem[]) => void;
}) {
  const [libId, setLibId] = useState<number | null | undefined>(undefined);
  const [store, setStore] = useState<CanvasStore | null>(null);
  const [items, setItems] = useState<Record<number, ImageItem>>({});
  /** 待选画布：从图库/灯箱/粘贴等入口进来时先问「加到哪张」，避免默认塞进当前画布 */
  const [pendingIds, setPendingIds] = useState<number[] | null>(null);
  /** 连线模式：第一次点击定起点，第二次定终点 */
  const [arrowMode, setArrowMode] = useState(false);
  /**
   * 起点：fixed=true 表示已经吸附到角/边中点；
   * 否则 rect 存在时按「朝向另一端」实时求边缘，都没有则是自由点。
   */
  const [arrowFrom, setArrowFrom] = useState<{
    x: number;
    y: number;
    rect: Rect | null;
    fixed: boolean;
  } | null>(null);
  /** 连线过程中的跟随点：第二下没落之前也要看得见线 */
  const [arrowCursor, setArrowCursor] = useState<{ x: number; y: number } | null>(null);
  /** 最近的角 / 边中点：悬停时高亮，提示「松手就吸这里」 */
  const [snapHint, setSnapHint] = useState<SnapAnchor | null>(null);
  /** 新连线使用的颜色 / 粗细；选中已有连线时改的是那一条 */
  const [arrowStyle, setArrowStyle] = useState<{ color: string; width: number }>({ color: '#ff4d8d', width: 2 });
  const [arrowSel, setArrowSel] = useState<string | null>(null);
  /** 新建形状沿用上次选择的颜色 */
  const [shapeColor, setShapeColor] = useState(SHAPE_COLORS[0]);
  /**
   * 便签 / 形状的样式面板放在视口层而不是节点内部：
   * 节点都在 .cv-stage 的 transform 里，层级永远压不过工具条；拎出来才能不被遮挡。
   */
  const [styleTarget, setStyleTarget] = useState<{ kind: 'note' | 'shape'; id: string } | null>(null);
  const [exporting, setExporting] = useState('');
  /** 导出前预览：所见即所得，确认后才真正下载 */
  const [exportPreview, setExportPreview] = useState<{ kind: 'png' | 'pdf'; dataUrl: string } | null>(null);
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [tool, setTool] = useState<'select' | 'pan'>('select');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [drag, setDrag] = useState<DragState>(null);
  const [resize, setResize] = useState<ResizeState>(null);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [loading, setLoading] = useState(true);
  /** 文件拖到画布上方时的落点提示 */
  const [dropHint, setDropHint] = useState(false);

  const doc = useMemo<CanvasDoc | null>(() => {
    if (!store) return null;
    return store.boards.find((b) => b.id === store.activeId)?.doc ?? null;
  }, [store]);

  /** 所有修改都落到「当前 board」；切画布后旧闭包也不会写错画布 */
  const setDoc = useCallback((updater: (prev: CanvasDoc) => CanvasDoc) => {
    setStore((prev) => {
      if (!prev) return prev;
      const idx = prev.boards.findIndex((b) => b.id === prev.activeId);
      if (idx < 0) return prev;
      const cur = prev.boards[idx].doc;
      const next = updater(cur);
      if (next === cur) return prev;
      const boards = prev.boards.slice();
      boards[idx] = { ...boards[idx], doc: next };
      return { ...prev, boards };
    });
  }, []);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const dragItemRef = useRef<ImageItem | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const sizeRef = useRef({ w: 0, h: 0 });
  /** 记录已经适配过窗口的画布 id：切换画布时重新适应一次 */
  const fittedBoardRef = useRef('');
  const queueDoneRef = useRef(false);
  const docRef = useRef<CanvasDoc | null>(null);
  docRef.current = doc;
  const latestRef = useRef<{ lib: number | null | undefined; store: CanvasStore | null }>({
    lib: undefined,
    store: null,
  });
  latestRef.current = { lib: libId, store };

  const view = doc?.view ?? { x: 64, y: 64, zoom: 1 };
  const viewRef = useRef<CanvasView>(view);
  viewRef.current = view;

  /* --------------------------- 节点样式面板 --------------------------- */

  // 点空白、点工具条、点其它节点都收起面板；点样式按钮本身除外（否则刚打开就被关掉）
  useEffect(() => {
    if (!styleTarget) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest('.cv-node-style') || t?.closest('[data-style-toggle]')) return;
      setStyleTarget(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [styleTarget]);

  // 节点被删掉 / 切了画布：面板跟着消失，别停在一个不存在的对象上
  useEffect(() => {
    if (!styleTarget || !doc) return;
    const exists =
      styleTarget.kind === 'note'
        ? doc.notes.some((n) => n.id === styleTarget.id)
        : doc.shapes.some((s) => s.id === styleTarget.id);
    if (!exists) setStyleTarget(null);
  }, [doc, styleTarget]);

  /* ------------------------------ 载入与保存 ------------------------------ */

  useEffect(() => {
    let alive = true;
    api
      .libraries()
      .then((r) => {
        if (!alive) return;
        const id = r.activeId ?? null;
        setLibId(id);
        setStore(loadBoardStore(id, i18n.t('k7c3f1a5a')));
        setLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setLibId(null);
        setStore(loadBoardStore(null, i18n.t('k7c3f1a5a')));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  // 防抖保存（整份画布列表）；离开页面时再强制落一次
  useEffect(() => {
    if (libId === undefined || !store) return;
    const timer = window.setTimeout(() => saveBoardStore(libId, store), 300);
    return () => window.clearTimeout(timer);
  }, [libId, store]);

  useEffect(
    () => () => {
      const { lib, store: last } = latestRef.current;
      if (lib !== undefined && last) saveBoardStore(lib, last);
    },
    []
  );

  /* --------------------------- 素材数据回查与剔除 --------------------------- */

  const cardIds = useMemo(() => doc?.cards.map((c) => c.id) ?? [], [doc?.cards]);

  useEffect(() => {
    const missing = cardIds.filter((id) => !items[id]).slice(0, 500);
    if (!missing.length) return;
    let alive = true;
    const wanted = new Set(missing);
    api
      .imagesByIds(missing)
      .then((r) => {
        if (!alive) return;
        const got = new Map(r.items.map((it) => [it.id, it]));
        setItems((prev) => {
          const next = { ...prev };
          for (const it of r.items) next[it.id] = it;
          return next;
        });
        // 图库里已经删掉的 id：从画布上剔除，避免留下永远加载不出来的空卡
        if (got.size < wanted.size) {
          setDoc((prev) =>
            prev
              ? { ...prev, cards: prev.cards.filter((c) => !wanted.has(c.id) || got.has(c.id)) }
              : prev
          );
        }
      })
      .catch(quiet);
    return () => {
      alive = false;
    };
  }, [cardIds, items]);

  /* ------------------------------- 视口尺寸 ------------------------------- */

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      sizeRef.current = { w: r.width, h: r.height };
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fitView = useCallback((cards?: CanvasCard[]) => {
    const el = viewportRef.current;
    if (!el) return;
    const list = cards ?? docRef.current?.cards ?? [];
    const rect = el.getBoundingClientRect();
    const b = boundsOf(list);
    if (!b) {
      setDoc((prev) =>
        prev ? { ...prev, view: { x: rect.width / 2 - CARD_W / 2, y: rect.height / 2 - 160, zoom: 1 } } : prev
      );
      return;
    }
    const pad = 120;
    const zoom = clamp(Math.min((rect.width - pad) / b.w, (rect.height - pad) / b.h), ZOOM_MIN, 1.2);
    setDoc((prev) =>
      prev
        ? {
            ...prev,
            view: {
              x: (rect.width - b.w * zoom) / 2 - b.x * zoom,
              y: (rect.height - b.h * zoom) / 2 - b.y * zoom,
              zoom,
            },
          }
        : prev
    );
  }, []);

  // 打开 / 切到另一张画布且已有内容：自动适应窗口，避免停在空白角落
  useEffect(() => {
    if (!doc || !store) return;
    const boardId = store.activeId;
    if (fittedBoardRef.current === boardId) return;
    if (!doc.cards.length || sizeRef.current.w <= 0) return;
    fittedBoardRef.current = boardId;
    fitView(doc.cards);
  }, [doc, store, fitView]);

  /* ------------------------------- 添加素材 ------------------------------- */

  const addItems = useCallback(
    (list: ImageItem[], opts?: { select?: boolean; at?: { x: number; y: number } }) => {
      if (!list.length) return;
      setItems((prev) => {
        const next = { ...prev };
        for (const it of list) next[it.id] = it;
        return next;
      });
      const known = new Set((docRef.current?.cards ?? []).map((c) => c.id));
      const fresh = list.filter((it) => !known.has(it.id));
      if (!fresh.length) return;
      setDoc((prev) => {
        if (!prev) return prev;
        const el = viewportRef.current;
        const rect = el?.getBoundingClientRect();
        const v = prev.view;
        // 有落点（拖放/粘贴）就围着落点铺，否则放视口中心。
        // 素材抽屉展开时中心要左移，否则新卡片正好被抽屉盖住，看起来像「没加进来」。
        const reserveRight = pickerOpen ? 340 : 0;
        const cx = opts?.at?.x ?? (rect ? (rect.width - reserveRight) / 2 / v.zoom - v.x / v.zoom : 0);
        const cy = opts?.at?.y ?? (rect ? (rect.height / 2 - v.y) / v.zoom : 0);
        const gap = 20;

        // 列数同时受「数量」和「当前视口能放几列」限制：窄窗口里不会把新卡片排到屏幕外
        const availW = rect ? (rect.width - reserveRight) / v.zoom - 64 : 1200;
        const maxCols = Math.max(1, Math.floor((availW + gap) / (CARD_W + gap)));
        const cols = Math.min(maxCols, Math.max(1, Math.ceil(Math.sqrt(fresh.length))));
        const rowsItems: ImageItem[][] = [];
        for (let i = 0; i < fresh.length; i += cols) rowsItems.push(fresh.slice(i, i + cols));
        const rowHeights = rowsItems.map((row) => Math.max(...row.map((it) => cardHeight(it, CARD_W))));
        const blockW = Math.max(...rowsItems.map((row) => row.length * CARD_W + (row.length - 1) * gap));
        const blockH = rowHeights.reduce((a, b) => a + b, 0) + (rowsItems.length - 1) * gap;

        // 整块作为一个矩形找空地：便签/形状/链接卡也算障碍物
        const { x: x0, y: y0 } = freeSpot(docRects(prev), blockW, blockH, cx, cy, gap);

        const cards = [...prev.cards];
        let y = y0;
        rowsItems.forEach((row, ri) => {
          const rowW = row.length * CARD_W + (row.length - 1) * gap;
          let x = x0 + (blockW - rowW) / 2;
          for (const it of row) {
            cards.push({ id: it.id, x: Math.round(x), y, w: CARD_W, h: cardHeight(it, CARD_W) });
            x += CARD_W + gap;
          }
          y += rowHeights[ri] + gap;
        });
        return { ...prev, cards };
      });
      if (opts?.select !== false) setSelected(new Set(fresh.map((it) => it.id)));
      // 一次加很多张：自动缩放到能看全，避免新卡片落在当前视口外让人以为没加进来
      if (fresh.length >= 6) requestAnimationFrame(() => fitView());
    },
    [fitView, pickerOpen]
  );

  /* ------------------------- 粘贴 / 拖入 / 文件夹导入 ------------------------- */

  /** 本地文件先入库，再摆到画布上（粘贴、系统拖入、文件夹导入共用） */
  const uploadAndAdd = useCallback(
    async (files: File[], at?: { x: number; y: number }) => {
      const media = files.filter(
        (f) =>
          f.type.startsWith('image/') ||
          f.type.startsWith('video/') ||
          /\.(jpe?g|png|webp|gif|bmp|avif|heic|tiff?|svg|mp4|webm|mov|mkv)$/i.test(f.name)
      );
      if (!media.length) return;
      const queue = [...media];
      const added: ImageItem[] = [];
      let failed = 0;
      const worker = async () => {
        for (;;) {
          const f = queue.shift();
          if (!f) return;
          try {
            const r = await api.uploadFile(f);
            if (r?.image) added.push(r.image);
            else failed++;
          } catch {
            failed++;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
      if (added.length) {
        addItems(added, { at });
        onToast(i18n.t('k7c3f1a4f', { p0: added.length }));
      }
      if (failed) onToast(i18n.t('k7c3f1a50'), 'error');
    },
    [addItems, onToast]
  );

  // Ctrl+V：截图或复制的图片文件直接落到画布
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      // 大图预览打开时不抢粘贴
      if (document.querySelector('.lightbox')) return;
      const el = document.activeElement;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable)) {
        return;
      }
      const files = Array.from(e.clipboardData?.files || []);
      if (!files.length) return;
      e.preventDefault();
      void uploadAndAdd(files);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [uploadAndAdd]);

  /** 直接加到「当前画布」：扩展采集等后台来源不弹选择框，避免打断用户 */
  const addIdsToActive = useCallback(
    async (ids: number[]) => {
      const known = new Set(docRef.current?.cards.map((c) => c.id) ?? []);
      const missing = ids.filter((id) => !known.has(id)).slice(0, 500);
      if (!missing.length) return;
      const r = await api.imagesByIds(missing).catch(() => null);
      if (!r?.items.length) return;
      addItems(r.items);
      onToast(i18n.t('k7c3f1a4f', { p0: r.items.length }));
    },
    [addItems, onToast]
  );

  // 图库/灯箱「发送到画布」：先问加到哪张画布，不再默认塞进当前画布
  useEffect(() => {
    const merge = (ids: number[]) => {
      if (!ids.length) return;
      setPendingIds((prev) => [...new Set([...(prev || []), ...ids])]);
    };
    const onAdd = (e: Event) => {
      const d = (e as CustomEvent<{ ids?: number[] }>).detail;
      merge(Array.isArray(d?.ids) ? d.ids.map(Number).filter((n) => n > 0) : []);
      // 画布已经开着时队列没人消费，清掉，避免下次进来又弹一次选择框
      window.setTimeout(() => takeQueuedCanvasAdd(), 0);
    };
    // 扩展采集等后台来源：不抢当前页面，直接落到当前画布
    const onPush = (e: Event) => {
      const d = (e as CustomEvent<{ ids?: number[] }>).detail;
      const ids = Array.isArray(d?.ids) ? d.ids.map(Number).filter((n) => n > 0) : [];
      if (!ids.length) return;
      window.setTimeout(() => takeQueuedCanvasAdd(), 0);
      void addIdsToActive(ids);
    };
    window.addEventListener('tuku:canvas-add', onAdd);
    window.addEventListener('tuku:canvas-push', onPush);
    return () => {
      window.removeEventListener('tuku:canvas-add', onAdd);
      window.removeEventListener('tuku:canvas-push', onPush);
    };
  }, [addIdsToActive]);

  // 从图库切过来时，暂存的 id 交给选择框处理
  useEffect(() => {
    if (libId === undefined || !store || queueDoneRef.current) return;
    queueDoneRef.current = true;
    const ids = takeQueuedCanvasAdd();
    if (ids.length) setPendingIds(ids);
  }, [libId, store]);

  /* ------------------------------- 画布管理 ------------------------------- */

  const switchBoard = useCallback(
    (id: string) => {
      setStore((prev) => (prev && prev.activeId !== id ? { ...prev, activeId: id } : prev));
      setSelected(new Set());
    },
    []
  );

  const createBoard = useCallback(() => {
    setStore((prev) => {
      if (!prev) return prev;
      const board = {
        id: makeBoardId(),
        name: nextBoardName(prev.boards, i18n.t('k7c3f1a3b')),
        doc: emptyDoc(),
      };
      return { ...prev, boards: [...prev.boards, board], activeId: board.id };
    });
    setSelected(new Set());
    onToast(i18n.t('k7c3f1a54'));
  }, [onToast]);

  const renameBoard = useCallback(async () => {
    const cur = store?.boards.find((b) => b.id === store.activeId);
    if (!cur) return;
    // Electron 不支持 window.prompt，必须用应用内对话框
    const input = await promptDialog(i18n.t('k7c3f1a58'), cur.name);
    const name = String(input || '').trim();
    if (!name || name === cur.name) return;
    setStore((prev) =>
      prev
        ? { ...prev, boards: prev.boards.map((b) => (b.id === cur.id ? { ...b, name } : b)) }
        : prev
    );
  }, [store]);

  const deleteBoard = useCallback(async () => {
    const cur = store?.boards.find((b) => b.id === store.activeId);
    if (!cur) return;
    // 确认框放在 state updater 之外：updater 可能被重复调用，且取消时不能顺手清空选区
    if (!(await confirmDialog(i18n.t('k7c3f1a57', { p0: cur.name })))) return;
    setStore((prev) => {
      if (!prev) return prev;
      let boards = prev.boards.filter((b) => b.id !== cur.id);
      if (!boards.length) {
        boards = [{ id: makeBoardId(), name: i18n.t('k7c3f1a5a'), doc: emptyDoc() }];
      }
      return { ...prev, boards, activeId: boards.some((b) => b.id === prev.activeId) ? prev.activeId : boards[0].id };
    });
    setSelected(new Set());
  }, [store]);

  /**
   * 选择框确认：把待加入的素材放到指定画布（或新建一张）。
   * addItems 读的是「当前 board」，所以先切画布，等状态落地后再落图。
   */
  const chooseTarget = useCallback(
    async (target: string) => {
      const ids = pendingIds || [];
      setPendingIds(null);
      if (!ids.length) return;
      const r = await api.imagesByIds(ids.slice(0, 500)).catch(() => null);
      if (!r?.items.length) {
        onToast(i18n.t('k7c3f1a40'), 'error');
        return;
      }
      if (target === 'new') {
        const board = {
          id: makeBoardId(),
          name: nextBoardName(store?.boards ?? [], i18n.t('k7c3f1a3b')),
          doc: emptyDoc(),
        };
        setStore((prev) => (prev ? { ...prev, boards: [...prev.boards, board], activeId: board.id } : prev));
      } else {
        setStore((prev) => (prev ? { ...prev, activeId: target } : prev));
      }
      requestAnimationFrame(() => {
        addItems(r.items, { select: true });
        onToast(i18n.t('k7c3f1a4f', { p0: r.items.length }));
      });
    },
    [pendingIds, store, addItems, onToast]
  );

  /* ------------------------------- 视图操作 ------------------------------- */

  const zoomBy = useCallback((factor: number) => {
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const v = viewRef.current;
    const zoom = clamp(v.zoom * factor, ZOOM_MIN, ZOOM_MAX);
    if (zoom === v.zoom) return;
    const wx = (rect.width / 2 - v.x) / v.zoom;
    const wy = (rect.height / 2 - v.y) / v.zoom;
    setDoc((prev) =>
      prev ? { ...prev, view: { x: rect.width / 2 - wx * zoom, y: rect.height / 2 - wy * zoom, zoom } } : prev
    );
  }, []);

  const arrange = useCallback(() => {
    setDoc((prev) => {
      if (!prev || !prev.cards.length) return prev;
      const rect = viewportRef.current?.getBoundingClientRect();
      const worldW = ((rect?.width || 1200) - 120) / prev.view.zoom;
      const gap = 24;
      const cols = Math.max(1, Math.floor(worldW / (CARD_W + gap)));
      const sorted = [...prev.cards].sort((a, b) => a.y - b.y || a.x - b.x);
      const rows: CanvasCard[][] = [];
      for (let i = 0; i < sorted.length; i += cols) rows.push(sorted.slice(i, i + cols));
      let y = 0;
      const cards: CanvasCard[] = [];
      for (const row of rows) {
        const rowH = Math.max(...row.map((c) => c.h));
        let x = 0;
        for (const c of row) {
          cards.push({ ...c, x, y });
          x += c.w + gap;
        }
        y += rowH + gap;
      }
      return { ...prev, cards };
    });
    // 等布局状态落地后再适配一次窗口
    window.setTimeout(() => fitView(), 0);
    onToast(i18n.t('k7c3f1a43'));
  }, [fitView, onToast]);

  const removeSelected = useCallback(() => {
    if (!selected.size) return;
    const ids = selected;
    setDoc((prev) => (prev ? { ...prev, cards: prev.cards.filter((c) => !ids.has(c.id)) } : prev));
    setSelected(new Set());
    onToast(i18n.t('k7c3f1a42'));
  }, [selected, onToast]);

  const clearBoard = useCallback(async () => {
    const d = docRef.current;
    if (!d || (!d.cards.length && !d.notes.length && !d.shapes.length && !d.links.length && !d.arrows.length)) return;
    if (!(await confirmDialog(i18n.t('k7c3f1a3d')))) return;
    // 清空是「整张画布」：便签/形状/链接/连线一起清，避免留下孤立的线
    setDoc((prev) => ({ ...prev, cards: [], notes: [], shapes: [], links: [], arrows: [] }));
    setSelected(new Set());
    onToast(i18n.t('k7c3f1a3c'));
  }, [onToast]);

  /** 空画布一键铺入最近素材：不用先打开抽屉也能把画布填满 */
  const fillRecent = useCallback(() => {
    api
      .images(DEFAULT_FILTERS, 1, 60)
      .then((r) => {
        if (!r.items.length) {
          onToast(i18n.t('k7c3f1a40'));
          return;
        }
        addItems(r.items);
        onToast(i18n.t('k7c3f1a35'));
      })
      .catch((e) => onToast((e as Error).message, 'error'));
  }, [addItems, onToast]);

  const openById = useCallback(
    (id: number) => {
      const item = items[id];
      if (!item) return;
      const pool = (docRef.current?.cards ?? []).map((c) => items[c.id]).filter(Boolean) as ImageItem[];
      onOpen(item, pool.length ? pool : [item]);
    },
    [items, onOpen]
  );

  /* ------------------------------ 指针手势 ------------------------------ */

  const handleMove = useCallback((e: PointerEvent) => {
    const g = gestureRef.current;
    if (!g) return;
    if (g.kind === 'pan') {
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      setDoc((prev) =>
        prev ? { ...prev, view: { ...prev.view, x: g.viewX + dx, y: g.viewY + dy } } : prev
      );
      return;
    }
    if (g.kind === 'move') {
      setDrag({
        ids: new Set(g.ids),
        dx: (e.clientX - g.startX) / g.zoom,
        dy: (e.clientY - g.startY) / g.zoom,
      });
      return;
    }
    if (g.kind === 'resize') {
      const w = clamp(g.w + (e.clientX - g.startX) / g.zoom, CARD_MIN_W, CARD_MAX_W);
      setResize({ id: g.id, w });
      return;
    }
    if (g.kind === 'paint') {
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const v = viewRef.current;
      const dist = Math.hypot(e.clientX - g.lastX, e.clientY - g.lastY);
      const steps = Math.max(1, Math.ceil(dist / 8));
      let changed = false;
      for (let i = 1; i <= steps; i += 1) {
        const cx = g.lastX + ((e.clientX - g.lastX) * i) / steps;
        const cy = g.lastY + ((e.clientY - g.lastY) * i) / steps;
        const wx = (cx - rect.left - v.x) / v.zoom;
        const wy = (cy - rect.top - v.y) / v.zoom;
        const cards = docRef.current?.cards ?? [];
        for (let k = cards.length - 1; k >= 0; k -= 1) {
          const c = cards[k];
          if (wx < c.x || wx > c.x + c.w || wy < c.y || wy > c.y + c.h) continue;
          if (g.visited.has(c.id)) break;
          g.visited.add(c.id);
          if (g.mode === null) g.mode = !g.base.has(c.id);
          if (g.mode) g.working.add(c.id);
          else g.working.delete(c.id);
          changed = true;
          break;
        }
      }
      g.lastX = e.clientX;
      g.lastY = e.clientY;
      if (changed) setSelected(new Set(g.working));
      return;
    }
  }, []);

  const handleUp = useCallback((e: PointerEvent) => {
    const g = gestureRef.current;
    if (!g) return;
    if (g.kind === 'move') {
      const dx = (e.clientX - g.startX) / g.zoom;
      const dy = (e.clientY - g.startY) / g.zoom;
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        setDoc((prev) =>
          prev
            ? {
                ...prev,
                cards: prev.cards.map((c) =>
                  g.origin[c.id] ? { ...c, x: Math.round(g.origin[c.id].x + dx), y: Math.round(g.origin[c.id].y + dy) } : c
                ),
              }
            : prev
        );
      }
    } else if (g.kind === 'resize') {
      const w = clamp(g.w + (e.clientX - g.startX) / g.zoom, CARD_MIN_W, CARD_MAX_W);
      const ratio = g.ratio;
      setDoc((prev) =>
        prev
          ? {
              ...prev,
              cards: prev.cards.map((c) =>
                c.id === g.id ? { ...c, w: Math.round(w), h: Math.max(40, Math.round(w * ratio)) } : c
              ),
            }
          : prev
      );
    }
    gestureRef.current = null;
    setDrag(null);
    setResize(null);
    window.removeEventListener('pointermove', handleMove);
    window.removeEventListener('pointerup', handleUp);
    window.removeEventListener('pointercancel', handleUp);
  }, [handleMove]);

  const beginGesture = useCallback(
    (g: Gesture) => {
      gestureRef.current = g;
      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', handleUp);
      window.addEventListener('pointercancel', handleUp);
    },
    [handleMove, handleUp]
  );

  const onViewportDown = (e: React.PointerEvent) => {
    // 连线模式：两次点击定两端；第一下到第二下之间实时画预览线
    if (arrowMode) {
      if (e.button !== 0) return;
      e.preventDefault();
      const p = worldAt(e.clientX, e.clientY);
      const rects = docRects(docRef.current ?? emptyDoc());
      const tol = 18 / viewRef.current.zoom;
      const snap = snapAnchor(rects, p, tol);
      const rect = snap?.rect ?? hitNode(rects, p);
      const center = snap ? { x: snap.x, y: snap.y } : rect ? { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 } : p;
      if (!arrowFrom) {
        // 吸附到角/边中点时直接记住坐标；否则落到节点内则走「边缘出发」
        setArrowFrom({ ...center, rect: snap ? null : rect, fixed: !!snap });
        setArrowCursor(center);
        setSnapHint(snap);
      } else {
        if (!snap && !rect && !arrowFrom.fixed && !arrowFrom.rect && Math.hypot(center.x - arrowFrom.x, center.y - arrowFrom.y) < 4) {
          setArrowFrom(null);
          setArrowCursor(null);
          setSnapHint(null);
          return;
        }
        // 起点：吸附点保持不动；落在节点内则从朝向终点的边缘出发；自由点保留落点
        const start = arrowFrom.fixed
          ? { x: arrowFrom.x, y: arrowFrom.y }
          : arrowFrom.rect
            ? edgeOf(arrowFrom.rect, snap ?? (rect ? { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 } : p))
            : { x: arrowFrom.x, y: arrowFrom.y };
        // 终点：吸附点精确落位；落在节点内则收束到朝向起点的边缘
        const end = snap ? { x: snap.x, y: snap.y } : rect ? edgeOf(rect, start) : { x: center.x, y: center.y };
        setDoc((prev) => ({
          ...prev,
          arrows: [
            ...prev.arrows,
            {
              id: makeNodeId('a'),
              x1: start.x,
              y1: start.y,
              x2: end.x,
              y2: end.y,
              color: arrowStyle.color,
              width: arrowStyle.width,
            },
          ],
        }));
        setArrowFrom(null);
        setArrowCursor(null);
        setSnapHint(null);
        setArrowMode(false);
      }
      return;
    }
    if (arrowSel) setArrowSel(null);
    // 中键 / 右键 / 空格 / 手型模式都进入平移；默认左键拖空白是沿轨迹划过选中
    if (e.button === 1 || e.button === 2 || spaceHeld || tool === 'pan') {
      e.preventDefault();
      beginGesture({ kind: 'pan', startX: e.clientX, startY: e.clientY, viewX: view.x, viewY: view.y });
      return;
    }
    if (e.button !== 0) return;
    // 点在空白处：按住拖拽沿轨迹划过卡片连续选中；Ctrl/Shift 保留原选区并反向取消划过的卡片
    const additive = e.ctrlKey || e.metaKey || e.shiftKey;
    const base = additive ? new Set(selected) : new Set<number>();
    if (!additive) setSelected(new Set());
    beginGesture({
      kind: 'paint',
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      base,
      working: new Set(base),
      visited: new Set<number>(),
      mode: null,
    });
  };

  const onCardDown = (e: React.PointerEvent, card: CanvasCard) => {
    if (e.button !== 0 || spaceHeld || tool === 'pan') return; // 交给画布平移
    e.stopPropagation();
    const additive = e.ctrlKey || e.metaKey || e.shiftKey;
    let next = selected;
    if (additive) {
      next = new Set(selected);
      if (next.has(card.id)) next.delete(card.id);
      else next.add(card.id);
    } else if (!selected.has(card.id)) {
      next = new Set([card.id]);
    }
    setSelected(next);
    if (!next.has(card.id)) return;
    const origin: Record<number, { x: number; y: number }> = {};
    for (const c of docRef.current?.cards ?? []) if (next.has(c.id)) origin[c.id] = { x: c.x, y: c.y };
    beginGesture({
      kind: 'move',
      startX: e.clientX,
      startY: e.clientY,
      zoom: viewRef.current.zoom,
      ids: [...next],
      origin,
    });
  };

  const onResizeDown = (e: React.PointerEvent, card: CanvasCard) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    beginGesture({
      kind: 'resize',
      startX: e.clientX,
      zoom: viewRef.current.zoom,
      id: card.id,
      w: card.w,
      ratio: card.h / card.w,
    });
  };

  useEffect(
    () => () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
    },
    [handleMove, handleUp]
  );

  /* ------------------------------ 滚轮与键盘 ------------------------------ */

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = viewRef.current;
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const factor = Math.exp(-e.deltaY * 0.0015);
      const zoom = clamp(v.zoom * factor, ZOOM_MIN, ZOOM_MAX);
      if (zoom === v.zoom) return;
      const wx = (px - v.x) / v.zoom;
      const wy = (py - v.y) / v.zoom;
      setDoc((prev) =>
        prev ? { ...prev, view: { x: px - wx * zoom, y: py - wy * zoom, zoom } } : prev
      );
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  useEffect(() => {
    const isTyping = () => {
      const a = document.activeElement;
      return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || (a as HTMLElement).isContentEditable);
    };
    const down = (e: KeyboardEvent) => {
      // 大图预览 / 工具箱打开时让位：空格在大图里是播放/退出预览，不能同时进平移
      if (document.querySelector('.lightbox, .tk-backdrop, .cmp-overlay')) return;
      if (e.code === 'Space' && !isTyping()) {
        e.preventDefault();
        setSpaceHeld(true);
        return;
      }
      if (isTyping()) return;
      if (e.key === 'Escape') {
        setSelected(new Set());
        setPickerOpen(false);
        setArrowMode(false);
        setArrowFrom(null);
        setArrowCursor(null);
        setSnapHint(null);
        setArrowSel(null);
        setStyleTarget(null);
        setExportPreview(null);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (arrowSel) {
          e.preventDefault();
          setDoc((prev) => (prev ? { ...prev, arrows: prev.arrows.filter((a) => a.id !== arrowSel) } : prev));
          setArrowSel(null);
        } else if (selected.size) {
          e.preventDefault();
          removeSelected();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelected(new Set(docRef.current?.cards.map((c) => c.id) ?? []));
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceHeld(false);
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, [selected, removeSelected, arrowSel, setDoc]);

  /* ------------------------------ 画布元素 ------------------------------ */

  /** 视口中心对应的世界坐标（新元素默认落在这里） */
  const centerWorld = () => {
    const rect = viewportRef.current?.getBoundingClientRect();
    const v = viewRef.current;
    return {
      x: (rect ? rect.width / 2 - v.x : 0) / v.zoom,
      y: (rect ? rect.height / 2 - v.y : 0) / v.zoom,
    };
  };

  const addNote = useCallback(
    (text = '', color = '#f5e6a8') => {
      const c = centerWorld();
      setDoc((prev) => {
        const spot = freeSpot(docRects(prev), 240, 160, c.x, c.y);
        return {
          ...prev,
          notes: [
            ...prev.notes,
            {
              id: makeNodeId('n'),
              x: spot.x,
              y: spot.y,
              w: 240,
              h: 160,
              text,
              color,
              fontSize: 14,
              textColor: '#241f16',
              noteShape: 'rounded',
            },
          ],
        };
      });
    },
    [setDoc]
  );

  const addShape = useCallback(
    (shape: CanvasShapeKind = 'rect') => {
      const c = centerWorld();
      setDoc((prev) => {
        const spot = freeSpot(docRects(prev), 320, 240, c.x, c.y);
        return {
          ...prev,
          shapes: [
            ...prev.shapes,
            {
              id: makeNodeId('s'),
              x: spot.x,
              y: spot.y,
              w: 320,
              h: 240,
              shape,
              color: shapeColor,
            },
          ],
        };
      });
    },
    [setDoc, shapeColor]
  );

  const addLink = useCallback(async () => {
    const input = await promptDialog(i18n.t('k7c3f1c04'), 'https://', 'https://example.com');
    const url = String(input || '').trim();
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) {
      onToast(i18n.t('k7c3f1c4c'), 'error');
      return;
    }
    let title = url;
    try {
      title = new URL(url).hostname.replace(/^www\./, '');
    } catch {
      /* 保留原串 */
    }
    const c = centerWorld();
    setDoc((prev) => {
      const spot = freeSpot(docRects(prev), 360, 240, c.x, c.y);
      return {
        ...prev,
        links: [
          ...prev.links,
          { id: makeNodeId('l'), x: spot.x, y: spot.y, w: 360, h: 240, url, title },
        ],
      };
    });
  }, [setDoc, onToast]);

  const moveNode = useCallback(
    (id: string, x: number, y: number) => {
      setDoc((prev) => ({
        ...prev,
        notes: prev.notes.map((n) => (n.id === id ? { ...n, x, y } : n)),
        shapes: prev.shapes.map((s) => (s.id === id ? { ...s, x, y } : s)),
        links: prev.links.map((l) => (l.id === id ? { ...l, x, y } : l)),
      }));
    },
    [setDoc]
  );

  const changeNote = useCallback(
    (id: string, patch: Partial<CanvasNote>) => {
      setDoc((prev) => ({ ...prev, notes: prev.notes.map((n) => (n.id === id ? { ...n, ...patch } : n)) }));
    },
    [setDoc]
  );

  const changeShape = useCallback(
    (id: string, patch: Partial<CanvasShape>) => {
      if (patch.color) setShapeColor(patch.color);
      setDoc((prev) => ({ ...prev, shapes: prev.shapes.map((s) => (s.id === id ? { ...s, ...patch } : s)) }));
    },
    [setDoc]
  );

  /** 改连线样式：没有选中线时只影响下一条，选中时立刻改当前这条 */
  const applyArrowStyle = useCallback(
    (patch: Partial<{ color: string; width: number }>) => {
      setArrowStyle((prev) => ({ ...prev, ...patch }));
      if (!arrowSel) return;
      setDoc((prev) =>
        prev
          ? { ...prev, arrows: prev.arrows.map((a) => (a.id === arrowSel ? { ...a, ...patch } : a)) }
          : prev
      );
    },
    [arrowSel, setDoc]
  );

  const deleteNode = useCallback(
    (id: string) => {
      setDoc((prev) => ({
        ...prev,
        notes: prev.notes.filter((n) => n.id !== id),
        shapes: prev.shapes.filter((s) => s.id !== id),
        links: prev.links.filter((l) => l.id !== id),
        arrows: prev.arrows.filter((a) => a.id !== id),
      }));
    },
    [setDoc]
  );

  /** 模板：用「2/3/5 列网格」铺便签，和已有元素自动错开，落地后每个节点都能拖动缩放 */
  const addTemplate = useCallback(
    (kind: 'mood' | 'character' | 'competitor' | 'storyboard' | 'journey' | 'swot' | 'kanban') => {
      const titles =
        kind === 'mood'
          ? [i18n.t('k7c3f1c13'), i18n.t('k7c3f1c14'), i18n.t('k7c3f1c15'), i18n.t('k7c3f1c16')]
          : kind === 'character'
            ? [i18n.t('k7c3f1c17'), i18n.t('k7c3f1c18'), i18n.t('k7c3f1c19'), i18n.t('k7c3f1c20')]
            : kind === 'competitor'
              ? [i18n.t('k7c3f1c21'), i18n.t('k7c3f1c22'), i18n.t('k7c3f1c23'), i18n.t('k7c3f1c24')]
              : kind === 'storyboard'
                ? [1, 2, 3, 4, 5, 6].map((n) => i18n.t('k7c3f1c38', { p0: n }))
                : kind === 'journey'
                  ? [
                      i18n.t('k7c3f1c3a'),
                      i18n.t('k7c3f1c3b'),
                      i18n.t('k7c3f1c3c'),
                      i18n.t('k7c3f1c3d'),
                      i18n.t('k7c3f1c3e'),
                    ]
                  : kind === 'swot'
                    ? [
                        i18n.t('k7c3f1c40'),
                        i18n.t('k7c3f1c41'),
                        i18n.t('k7c3f1c42'),
                        i18n.t('k7c3f1c43'),
                      ]
                    : [i18n.t('k7c3f1c45'), i18n.t('k7c3f1c46'), i18n.t('k7c3f1c47')];
      const cols = kind === 'journey' ? 5 : kind === 'storyboard' || kind === 'kanban' ? 3 : 2;
      const nw = kind === 'journey' ? 200 : kind === 'kanban' ? 230 : 240;
      const nh = kind === 'kanban' ? 320 : kind === 'storyboard' ? 150 : 160;
      const gap = 20;
      const palette =
        kind === 'swot'
          ? ['#d8f0d0', '#f7d6e0', '#cfd8f7', '#f5e6a8']
          : ['#f5e6a8', '#cfd8f7', '#d8f0d0', '#f7d6e0', '#e7d9ff', '#ffe0c2'];
      const rows = Math.ceil(titles.length / cols);
      const blockW = cols * nw + (cols - 1) * gap;
      const blockH = rows * nh + (rows - 1) * gap;
      setDoc((prev) => {
        const v = prev.view;
        const rect = viewportRef.current?.getBoundingClientRect();
        // 工具条悬浮在左上角：模板的落点和随后的取景都要让开它，不能把第一行便签塞到工具条底下
        const toolbar = document.querySelector('.cv-toolbar') as HTMLElement | null;
        const tb = toolbar?.getBoundingClientRect();
        const safeTop = rect && tb ? Math.max(0, tb.bottom - rect.top + 20) : 76;
        const vw = rect?.width ?? 1200;
        const vh = rect?.height ?? 800;
        const anchorCy = Math.max(vh / 2, safeTop + (blockH * v.zoom) / 2 + 8);
        const cx = (vw / 2 - v.x) / v.zoom;
        const cy = (anchorCy - v.y) / v.zoom;
        const spot = freeSpot(docRects(prev), blockW, blockH, cx, cy, gap);
        const notes = titles.map((t, i) => ({
          id: makeNodeId('n'),
          x: spot.x + (i % cols) * (nw + gap),
          y: spot.y + Math.floor(i / cols) * (nh + gap),
          w: nw,
          h: nh,
          text: t,
          color: palette[i % palette.length],
          fontSize: 14,
          textColor: '#241f16',
          noteShape: 'rounded' as const,
        }));
        // 模板可能被 freeSpot 挪到视口外：把取景移到模板上，保证一眼能看到全部便签
        const availW = Math.max(120, vw - 48);
        const availH = Math.max(120, vh - safeTop - 24);
        const zoom = clamp(Math.min(v.zoom, availW / blockW, availH / blockH), ZOOM_MIN, ZOOM_MAX);
        const view = {
          x: vw / 2 - (spot.x + blockW / 2) * zoom,
          y: (safeTop + vh) / 2 - (spot.y + blockH / 2) * zoom,
          zoom,
        };
        return { ...prev, notes: [...prev.notes, ...notes], view };
      });
      onToast(i18n.t('k7c3f1c25'));
    },
    [setDoc, onToast]
  );

  const doExport = useCallback(
    async (kind: 'png' | 'pdf') => {
      if (!doc) return;
      setExportPreview(null);
      setExporting(kind);
      try {
        const name = store?.boards.find((b) => b.id === store.activeId)?.name || 'canvas';
        const blob = kind === 'png' ? await exportCanvasPng(doc, items) : await exportCanvasPdf(doc, items);
        downloadBlob(blob, `${name}.${kind}`);
        onToast(i18n.t('k7c3f1c26'));
      } catch (err) {
        onToast((err as Error).message || i18n.t('k7c3f1c27'), 'error');
      } finally {
        setExporting('');
      }
    },
    [doc, items, store, onToast]
  );

  /** 先渲染一张低分辨率预览，用户确认后再走完整导出 */
  const openExport = useCallback(
    async (kind: 'png' | 'pdf') => {
      if (!doc) return;
      setExporting(kind);
      try {
        setExportPreview({ kind, dataUrl: await renderCanvasPreview(doc, items) });
      } catch (err) {
        onToast((err as Error).message || i18n.t('k7c3f1c27'), 'error');
      } finally {
        setExporting('');
      }
    },
    [doc, items, onToast]
  );

  /* ------------------------------ 拖放与导入 ------------------------------ */

  /** 屏幕坐标 → 画布世界坐标（缩放/平移都折算进去） */
  const worldAt = (clientX: number, clientY: number) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    const v = viewRef.current;
    return {
      x: (clientX - (rect?.left || 0) - v.x) / v.zoom,
      y: (clientY - (rect?.top || 0) - v.y) / v.zoom,
    };
  };

  const onDropFiles = (e: React.DragEvent) => {
    e.preventDefault();
    setDropHint(false);
    const at = worldAt(e.clientX, e.clientY);
    // 素材抽屉里拖出来的：按松手位置落一张
    const picked = dragItemRef.current;
    dragItemRef.current = null;
    if (picked) {
      addItems([picked], { at });
      return;
    }
    void filesFromDrop(e.dataTransfer).then((files) => {
      if (files.length) void uploadAndAdd(files, at);
    });
  };

  const onFolderPicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length) void uploadAndAdd(files);
  };

  /* -------------------------------- 渲染 -------------------------------- */

  const { visible, cullCount } = useMemo(() => {
    const cards = doc?.cards ?? [];
    const el = viewportRef.current;
    const w = el?.clientWidth ?? 0;
    const h = el?.clientHeight ?? 0;
    if (!w || !h) return { visible: cards, cullCount: 0 };
    const x1 = (-view.x) / view.zoom - 240;
    const y1 = (-view.y) / view.zoom - 240;
    const x2 = (w - view.x) / view.zoom + 240;
    const y2 = (h - view.y) / view.zoom + 240;
    const list = cards.filter((c) => c.x < x2 && c.x + c.w > x1 && c.y < y2 && c.y + c.h > y1);
    return { visible: list, cullCount: cards.length - list.length };
  }, [doc?.cards, view.x, view.y, view.zoom]);

  const chosen = useMemo(() => new Set(doc?.cards.map((c) => c.id) ?? []), [doc?.cards]);
  /** 「清空画布」只要还有任何元素（卡片/便签/形状/链接/连线）就该可用 */
  const canClear =
    !!doc &&
    !!(doc.cards.length || doc.notes.length || doc.shapes.length || doc.links.length || doc.arrows.length);

  /** 样式面板跟随节点：用世界坐标 × 当前缩放/平移算屏幕位置，缩放拖动时不会跑偏 */
  const styleNote =
    styleTarget?.kind === 'note' ? (doc?.notes.find((n) => n.id === styleTarget.id) ?? null) : null;
  const styleShape =
    styleTarget?.kind === 'shape' ? (doc?.shapes.find((s) => s.id === styleTarget.id) ?? null) : null;
  const styleNode = styleNote ?? styleShape;
  const vpW = viewportRef.current?.clientWidth ?? 0;
  const vpH = viewportRef.current?.clientHeight ?? 0;
  const stylePos = styleNode
    ? {
        left: clamp(styleNode.x * view.zoom + view.x, 8, Math.max(8, vpW - 252)),
        top: clamp((styleNode.y + styleNode.h) * view.zoom + view.y + 8, 8, Math.max(8, vpH - 264)),
      }
    : undefined;

  return (
    <div className={`cv-root${tool === 'pan' || spaceHeld ? ' panning' : ''}`}>
      <div
        ref={viewportRef}
        className="cv-viewport"
        style={{
          backgroundSize: `${24 * view.zoom}px ${24 * view.zoom}px`,
          backgroundPosition: `${view.x}px ${view.y}px`,
        }}
        onPointerDown={onViewportDown}
        onPointerMove={(e) => {
          if (!arrowMode) return;
          const p = worldAt(e.clientX, e.clientY);
          setSnapHint(snapAnchor(docRects(docRef.current ?? emptyDoc()), p, 18 / view.zoom));
          if (arrowFrom) setArrowCursor(p);
        }}
        onContextMenu={(e) => e.preventDefault()}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          if (!dropHint) setDropHint(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropHint(false);
        }}
        onDrop={onDropFiles}
        onDoubleClick={(e) => {
          if (e.target === e.currentTarget) fitView();
        }}
      >
        <div
          className="cv-stage"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}
        >
          {doc?.shapes.map((s) => (
            <ShapeView
              key={s.id}
              shape={s}
              zoom={view.zoom}
              onMove={moveNode}
              onChange={changeShape}
              onDelete={deleteNode}
              onStyle={(id) => setStyleTarget({ kind: 'shape', id })}
            />
          ))}
          {visible.map((card) => (
            <CardView
              key={card.id}
              card={card}
              item={items[card.id]}
              selected={selected.has(card.id)}
              offset={drag && drag.ids.has(card.id) ? { dx: drag.dx, dy: drag.dy } : undefined}
              overrideW={resize?.id === card.id ? resize.w : undefined}
              onPointerDown={onCardDown}
              onResizeDown={onResizeDown}
              onOpen={openById}
            />
          ))}

          <Arrows
            arrows={doc?.arrows ?? []}
            zoom={view.zoom}
            arrowSel={arrowSel}
            arrowMode={arrowMode}
            arrowFrom={arrowFrom}
            arrowCursor={arrowCursor}
            snapHint={snapHint}
            arrowStyle={arrowStyle}
            onSelect={(a) => {
              setArrowSel(a.id);
              setArrowStyle({ color: a.color, width: a.width });
            }}
            onDelete={deleteNode}
          />

          {doc?.links.map((l) => (
            <LinkView key={l.id} link={l} zoom={view.zoom} onMove={moveNode} onDelete={deleteNode} />
          ))}

          {doc?.notes.map((n) => (
            <NoteView
              key={n.id}
              note={n}
              zoom={view.zoom}
              onMove={moveNode}
              onChange={changeNote}
              onDelete={deleteNode}
              onStyle={(id) => setStyleTarget({ kind: 'note', id })}
            />
          ))}
        </div>

        {styleNode && (
          <StylePanel
            note={styleNote}
            shape={styleShape}
            pos={stylePos}
            onChangeNote={changeNote}
            onChangeShape={changeShape}
          />
        )}

        {(arrowMode || arrowSel) && (
          <div className="cv-arrow-panel" onPointerDown={(e) => e.stopPropagation()}>
            <span className="cv-arrow-label">{i18n.t('k7c3f1c48')}</span>
            {ARROW_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={`cv-swatch${arrowStyle.color === c ? ' on' : ''}`}
                style={{ background: c }}
                title={c}
                onClick={() => applyArrowStyle({ color: c })}
              />
            ))}
            <span className="cv-tool-sep" />
            {ARROW_WIDTHS.map((w) => (
              <button
                key={w}
                type="button"
                className={`cv-width${arrowStyle.width === w ? ' on' : ''}`}
                title={`${i18n.t('k7c3f1c49')} ${w}px`}
                onClick={() => applyArrowStyle({ width: w })}
              >
                {w}
              </button>
            ))}
          </div>
        )}

        {arrowMode && (
          <div className="cv-arrow-hint">
            {arrowFrom ? i18n.t('k7c3f1c05') : i18n.t('k7c3f1c06')}
          </div>
        )}

        {dropHint && <div className="cv-drop">{i18n.t('k7c3f1a4d')}</div>}

        {!loading &&
          doc &&
          !doc.cards.length &&
          !doc.notes.length &&
          !doc.shapes.length &&
          !doc.links.length &&
          !doc.arrows.length && (
          <div className="cv-empty">
            <div className="cv-empty-icon">
              <IconLayers size={34} />
            </div>
            <b>{i18n.t('k7c3f1a36')}</b>
            <p>{i18n.t('k7c3f1a2f')}</p>
            <button type="button" className="btn primary" onClick={() => setPickerOpen(true)}>
              <IconPlus size={14} />
              {i18n.t('k7c3f1a30')}
            </button>
            <button type="button" className="btn" onClick={fillRecent}>
              {i18n.t('k7c3f1a4b')}
            </button>
          </div>
        )}

        {loading && <div className="cv-loading">{i18n.t('k7c3f1a3e')}</div>}
      </div>

      <CanvasToolbar
        boards={store?.boards ?? []}
        activeId={store?.activeId}
        hasDoc={!!doc}
        hasCards={!!doc?.cards.length}
        canClear={canClear}
        selectedCount={selected.size}
        cardCount={doc?.cards.length ?? 0}
        cullCount={cullCount}
        exporting={!!exporting}
        arrowMode={arrowMode}
        tool={tool}
        shapeColor={shapeColor}
        onSwitchBoard={switchBoard}
        onCreateBoard={createBoard}
        onRenameBoard={() => void renameBoard()}
        onDeleteBoard={deleteBoard}
        onOpenPicker={() => setPickerOpen(true)}
        onPickFolder={() => folderInputRef.current?.click()}
        onAddNote={() => addNote()}
        onAddShape={addShape}
        onAddLink={() => void addLink()}
        onToggleArrow={() => {
          setArrowMode((v) => !v);
          setArrowFrom(null);
          setArrowCursor(null);
          setSnapHint(null);
        }}
        onAddTemplate={addTemplate}
        onExport={(kind) => void openExport(kind)}
        onArrange={arrange}
        onFit={() => fitView()}
        onRemoveSelected={removeSelected}
        onClear={clearBoard}
        onToggleTool={() => setTool((t) => (t === 'pan' ? 'select' : 'pan'))}
      />

      <div className="cv-zoom">
        <button type="button" className="cv-icon-btn" onClick={() => zoomBy(1 / 1.25)} title={i18n.t('k7c3f1a49')}>
          <IconMinus size={14} />
        </button>
        <button type="button" className="cv-zoom-val" onClick={() => fitView()} title={i18n.t('k7c3f1a39')}>
          {Math.round(view.zoom * 100)}%
        </button>
        <button type="button" className="cv-icon-btn" onClick={() => zoomBy(1.25)} title={i18n.t('k7c3f1a4a')}>
          <IconPlus size={14} />
        </button>
      </div>

      <div className="cv-hint">{i18n.t('k7c3f1a3a')}</div>

      {pickerOpen && (
        <CanvasPicker
          chosen={chosen}
          onPick={(it) => addItems([it])}
          onDragStart={(it) => {
            dragItemRef.current = it;
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {pendingIds && (
        <div
          className="cv-mask"
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) setPendingIds(null);
          }}
        >
          <div className="cv-modal">
            <b>{i18n.t('k7c3f1a53')}</b>
            <p>{i18n.t('k7c3f1a5d', { p0: pendingIds.length })}</p>
            <div className="cv-board-list">
              {store?.boards.map((b) => (
                <button type="button" key={b.id} onClick={() => void chooseTarget(b.id)}>
                  <span>{b.name}</span>
                  <em>{b.doc.cards.length}</em>
                </button>
              ))}
            </div>
            <div className="cv-modal-actions">
              <button type="button" className="btn" onClick={() => setPendingIds(null)}>
                {i18n.t('k7c3f1a5c')}
              </button>
              <button type="button" className="btn primary" onClick={() => void chooseTarget('new')}>
                <IconPlus size={14} />
                {i18n.t('k7c3f1a54')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 文件夹批量导入：webkitdirectory 需要直接设 DOM 属性，React 没有对应类型 */}
      <input
        ref={(el) => {
          folderInputRef.current = el;
          if (el) {
            el.setAttribute('webkitdirectory', '');
            el.setAttribute('directory', '');
          }
        }}
        className="cv-file-input"
        type="file"
        accept="image/*,video/*"
        multiple
        onChange={onFolderPicked}
      />

      {/* 导出前预览：所见即所得，确认后再真正生成文件 */}
      {exportPreview && (
        <div
          className="cv-mask cv-export-preview"
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) setExportPreview(null);
          }}
        >
          <div className="cv-modal cv-export-modal">
            <b>
              {i18n.t('k7c3f1c2a')} · {exportPreview.kind === 'png' ? 'PNG' : 'PDF'}
            </b>
            <img src={exportPreview.dataUrl} alt={i18n.t('k7c3f1c2a')} />
            <div className="cv-modal-actions">
              <button type="button" className="btn" onClick={() => setExportPreview(null)}>
                {i18n.t('k7c3f1c2c')}
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={!!exporting}
                onClick={() => void doExport(exportPreview.kind)}
              >
                <IconDownload size={14} />
                {exporting ? i18n.t('k7c3f1c2d') : i18n.t('k7c3f1c2b')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
