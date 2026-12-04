import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AdjustParams, EditSaveOptions, EnhanceStandard, ImageItem } from '../types';
import { ADJUST_DEFAULTS, isAdjustDefault } from '../types';
import { api, BASE, quiet, revealFile } from '../api';
import ExportDialog from './ExportDialog';
import FormatConvertDialog from './FormatConvertDialog';
import WallpaperPreview from './WallpaperPreview';
import ImageToolkit, { type ToolkitTab } from './ImageToolkit';
import CompareView from './CompareView';
import i18n from '../i18n';
import { downloadPreview } from '../lib/preview-prefetch';

/** 取文件路径所在目录（用于「另存副本」默认落到原图目录） */
const dirOfPath = (p: string) => p.replace(/[\\/][^\\/]*$/, '') || p;
import CropOverlay, { initialRect, type CropRect } from './CropOverlay';
import {
  cropFocusRatio,
  cropOutputSize,
  cropRatioStr,
  defaultCropControls,
  type CropControlState,
} from './CropSettings';
import ColorRoom from './ColorRoom';
import MediaViewer from './MediaViewer';
import AnnotationLayer from './AnnotationLayer';
import CommentsPanel from './CommentsPanel';
import WatermarkStudio from './WatermarkStudio';
import ToolbarCustomizer from './ToolbarCustomizer';
import { usePinnedActions } from '../lib/pinned';

/** 顶栏默认放的「更多」项：标注、OCR、下载最常用，其余留在菜单里 */
const LB_PINNED_DEFAULT = ['anno', 'ocr', 'download'];
import InfoPanel from './lightbox/InfoPanel';
import FilmStrip from './lightbox/FilmStrip';
import SimilarPanel from './lightbox/SimilarPanel';
import CropPanel from './lightbox/CropPanel';
import ColorRoomBar from './lightbox/ColorRoomBar';
import EnhanceDialog from './lightbox/EnhanceDialog';
import LightboxContextMenu from './lightbox/ContextMenu';
import LightboxTopBar from './lightbox/TopBar';
import { buildLbActions } from './lightbox/actions';
import EditOpsPanel from './lightbox/EditOpsPanel';
import { confirmDialog } from './Dialogs';
import { ensureHardware } from '../lib/hardware';
import type { WbSample } from './AdjustPanel';

interface Props {
  items: ImageItem[];
  index: number;
  onClose: () => void;
  onIndex: (index: number) => void;
  onToggleFavorite: (item: ImageItem) => void;
  onSaveTags: (item: ImageItem, tags: string[]) => void;
  onDelete: (item: ImageItem) => void;
  /** style 省略时用设置里的默认铺底方式 */
  onSetWallpaper: (item: ImageItem, style?: string) => void;
  onReplaceItem: (item: ImageItem) => void;
  /** 标注数量变化，父级更新图库卡片的角标 */
  onAnnotCount?: (id: number, n: number) => void;
  onEnhance: (item: ImageItem, standard?: string, model?: string) => void;
  enhancing?: boolean;
  /** 标记已看后回传，父级同步列表状态（未看过角标会消失） */
  onViewed?: (item: ImageItem) => void;
  onDownload?: (item: ImageItem) => void;
  /** 星级 / 备注等自定义字段 */
  onPatch?: (item: ImageItem, patch: Partial<Pick<ImageItem, 'rating' | 'note'>>) => void;
  /** 按主色系筛选（跳到图库并只看同色系）；'gray' 表示黑白灰 */
  onFindColor?: (hue: string) => void;
  /** 跳到某张相似图：pool 为「当前图 + 相似结果」，id 为要看的图 */
  onOpenSimilar?: (pool: ImageItem[], id: number) => void;
  /** 去背景等操作的结果提示 */
  onChangeToast?: (msg: string) => void;
  /** 当前资源库：详情面板里显示「这张图属于哪个库」 */
  library?: { id?: string; name: string; path: string } | null;
  /** 打开堆叠查看器（看同素材的其他版本） */
  onOpenStack?: (stackId: number) => void;
  /** 跳到图库并只看某个文件夹（详情面板里点归属夹名） */
  onOpenFolder?: (folderId: number) => void;
  /** 详情面板里点「人物 #123」：跳到人物页并打开这个人的照片墙 */
  onGotoPerson?: (personId: number) => void;
}

const ZOOM_MIN = 1;
const ZOOM_MAX = 8;
/** 缩略图条只渲染当前附近的这些张，避免几百张时卡顿 */
const THUMB_WINDOW = 48;

/**
 * 轮子所在的那条链路上，有没有**还能往这个方向继续滚**的容器。
 *
 * 用途：灯箱的滚轮默认翻图，但只要指针压在一个可滚动的浮层（更多菜单、弹窗列表、
 * 信息栏）上，滚轮就应该归那个容器。判断「还能不能滚」比「是不是某个类名」更准：
 * 列表滚到底之后再滚，就该继续翻图，而不是整块死掉。
 */
function scrollsUnder(start: HTMLElement | null, deltaY: number): boolean {
  // 只看到灯箱根为止：外面的 .content 也在滚，把它算进来就再也翻不了图了
  const stop = start?.closest('.lightbox') ?? null;
  for (let el = start; el && el !== stop; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (!/(auto|scroll)/.test(style.overflowY)) continue;
    if (el.scrollHeight - el.clientHeight < 2) continue;
    if (style.overflowY === 'hidden') continue;
    const room = deltaY < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    if (room) return true;
  }
  return false;
}

export default function Lightbox({
  items,
  index,
  onClose,
  onIndex,
  onToggleFavorite,
  onSaveTags,
  onDelete,
  onSetWallpaper,
  onReplaceItem,
  onAnnotCount,
  onEnhance,
  enhancing,
  onViewed,
  onDownload,
  onPatch,
  onFindColor,
  onOpenSimilar,
  onChangeToast,
  library,
  onOpenStack,
  onOpenFolder,
  onGotoPerson,
}: Props) {
  const item = items[index];
  const [tagInput, setTagInput] = useState('');
  /* 该图归属的文件夹：补上「能加不能移」的缺口（Eagle 里详情区可直接移出） */
  const [imgFolders, setImgFolders] = useState<{ id: number; name: string; parent_id: number | null; path: string }[]>([]);
  const [rotating, setRotating] = useState<'cw' | 'ccw' | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [slideSec, setSlideSec] = useState(5);
  const [showThumbs, setShowThumbs] = useState(true);
  const [chrome, setChrome] = useState(true); // 幻灯片播放时自动隐藏界面
  const [aiDesc, setAiDesc] = useState<{ description?: string; issues?: string[]; quality?: number } | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [matting, setMatting] = useState(false); // 去背景进行中
  const [imgLoaded, setImgLoaded] = useState(false); // 主图解码完成前用缩略图垫底
  const [previewFailed, setPreviewFailed] = useState(false); // 预览图不可用 → 回退原图
  /** 垫底图：优先用上一张成功加载的预览图（比 640 缩略图清楚得多），首次进来才是缩略图 */
  const [backdropSrc, setBackdropSrc] = useState(() => {
    // 初值直接给当前图的缩略图：等 useEffect 里再设会有一次空帧（白闪）
    const first = items[index];
    return first?.thumbUrl ? BASE + first.thumbUrl : '';
  });
  /** 已换成原图：放大看细节、进调色台时才需要，浏览状态下不拉 20MB 的原图 */
  const [hq, setHq] = useState(false);
  /**
   * 按住看原图：按下 180ms 后临时切原图，松手立刻回预览。
   * 不写进 hq —— 那是一次性核对，松手后没必要一直把大文件挂在解码器里。
   */
  const [peek, setPeek] = useState(false);
  /** 按住手势生效中（与按钮锁定的原图区分，只影响提示文案） */
  const [peekHeld, setPeekHeld] = useState(false);
  const peekTimerRef = useRef<number | null>(null);
  const peekOnRef = useRef(false);
  /** 松手后紧跟的 click 要吞掉一次（否则会冒到 body 上把灯箱关掉）；下个任务自动复位，避免误吞后面的点击 */
  const peekSwallowRef = useRef(false);
  /* ---------------- 标注 / 评论（Eagle Annotations） ---------------- */
  const [annoMode, setAnnoMode] = useState(false);
  const [annoCount, setAnnoCount] = useState(0);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [cmtCount, setCmtCount] = useState(0);
  /* ---------------- 编辑（裁切面板 / 全屏调色台） ---------------- */
  const [editor, setEditor] = useState<null | 'crop'>(null);
  // 裁切参数与批量裁切台同一套（尺寸/比例/焦点），只是框铺在预览界面上
  const [crop, setCrop] = useState<CropControlState>(() => defaultCropControls('free'));
  const [cropRect, setCropRect] = useState<CropRect>({ x: 0, y: 0, w: 1, h: 1 });
  const [cropFocusBusy, setCropFocusBusy] = useState(false);
  const [adjust, setAdjust] = useState<AdjustParams>(ADJUST_DEFAULTS);
  const [saving, setSaving] = useState(false);
  // 同步锁：saving 是 state，要等下一次渲染才生效，而确认弹窗是 await，
  // 中间这段时间连点两次「确认」会提交两次裁切（第二次裁的是已裁过的图）。
  const saveLockRef = useRef(false);
  // 调色台：独立全屏界面，图上吸管取样的读数留给面板显示
  const [colorRoom, setColorRoom] = useState(false);
  const [sample, setSample] = useState<WbSample | null>(null);
  const colorRoomRef = useRef(false);
  colorRoomRef.current = colorRoom;
  // 保存方式：默认覆盖原图；切到「另存副本」时默认落在原图所在目录
  const [moreOpen, setMoreOpen] = useState(false); // 顶部「更多」菜单
  /** 大图右键菜单（在图片上右键）：常用操作不用再回到顶栏找 */
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const ctxRef = useRef<HTMLDivElement>(null);
  /** 上一组已预取的下/上一张（导航池补全会重复触发 effect，避免重复请求） */
  const prefetchSigRef = useRef('');
  // 哪些「更多」里的功能被用户挪到了顶栏（顺序即显示顺序）
  const [pinnedActs, setPinnedActs] = usePinnedActions('lightbox', LB_PINNED_DEFAULT);
  const [tczOpen, setTczOpen] = useState(false); // 自定义工具栏面板
  const [wmOpen, setWmOpen] = useState(false); // 水印 / 相框工作台
  const [rotOpen, setRotOpen] = useState(false); // 旋转方向菜单（左转 / 右转）
  // 画质增强：大图里点一下先选目标画质，未到 8K+ 都允许继续往上增强
  const [enhanceOpen, setEnhanceOpen] = useState(false);
  const [enhanceStandards, setEnhanceStandards] = useState<EnhanceStandard[]>([]);
  const [enhanceTarget, setEnhanceTarget] = useState('');
  // 灯箱里也要能选模型：默认跟设置一致，但允许这一张临时换（自动档/超分/细节修复）
  const [enhanceModelPick, setEnhanceModelPick] = useState('ai-auto');
  const [enhanceModelList, setEnhanceModelList] = useState<{
    builtin: { id: string; label: string; desc?: string }[];
    ai: { id: string; label: string; desc?: string; available?: boolean; tier?: 'core' | 'extra' }[];
    repair: { id: string; label: string; desc?: string; available?: boolean; tier?: 'core' | 'extra' }[];
    remote: { id: string; name: string }[];
  }>({ builtin: [], ai: [], repair: [], remote: [] });
  // 底部详情：默认只留一行摘要，要看完整字段再展开；选择记在本地，下次还按上次的样子
  const [infoOpen, setInfoOpen] = useState(() => localStorage.getItem('tuku:lb-info') === '1');
  // 素材工具箱（检查器 / OCR / 来源 / 版本 / 多区域裁切）；点开后只加载当前页签的数据
  const [toolkit, setToolkit] = useState<ToolkitTab | null>(null);
  // 图片对比：默认拿「当前 + 下一张」，可换两侧
  const [cmpIds, setCmpIds] = useState<{ left: number; right: number } | null>(null);
  // 非破坏编辑：设置开着时，保存默认记入操作链（不写原文件）
  const [ndOn, setNdOn] = useState(false);
  const [opsOpen, setOpsOpen] = useState(false); // 操作链面板
  const [exportOpen, setExportOpen] = useState(false);
  const [convertOpen, setConvertOpen] = useState(false);
  const [wpPreviewOpen, setWpPreviewOpen] = useState(false); // 「导出为图片」对话框
  // 默认「另存副本」：第一下保存不该把原图改掉。
  // 开了非破坏编辑则改默认「覆盖原图」——这条路径此时只记操作链，不会真的覆盖
  const [saveMode, setSaveMode] = useState<'overwrite' | 'copy'>('copy');
  const [targetDir, setTargetDir] = useState('');
  const [addToLibrary, setAddToLibrary] = useState(true);
  // 图片在 lightbox-body 内的实际渲染矩形（裁切选框与调色叠加层据此定位）
  const [frame, setFrame] = useState({ left: 0, top: 0, width: 0, height: 0 });
  const editorRef = useRef<null | 'crop' | 'color'>(null);
  editorRef.current = editor;
  const annoRef = useRef(false);
  annoRef.current = annoMode;
  // 「找相似」面板：相似度阈值可调，结果可点击跳转
  const [sim, setSim] = useState<{
    open: boolean;
    minCos: number;
    items: ImageItem[];
    loading: boolean;
    error: string;
  }>({ open: false, minCos: 0.9, items: [], loading: false, error: '' });

  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const draggedRef = useRef(false);
  const wheelAcc = useRef(0);
  const wheelLock = useRef(0);
  const hideTimer = useRef<number | null>(null);
  const indexRef = useRef(index);
  indexRef.current = index;
  /**
   * items 每次父组件渲染都可能是新数组：键盘 handler 里直接读闭包会拿到旧对象
   * （长度没变时依赖数组也不会重建 handler，星级/收藏会打到上一版数据上）。
   */
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const offsetRef = useRef(offset);
  offsetRef.current = offset;
  const imgRef = useRef<HTMLImageElement | null>(null);

  /* 卸载兜底：幻灯片播放中直接关闭时，隐藏界面的定时器不再逃逸 */
  useEffect(
    () => () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
    },
    []
  );

  const currentId = item?.id;

  /* ------- 找相似：面板打开 / 阈值变化 / 切图后自动（防抖）拉取 ------- */
  useEffect(() => {
    if (!sim.open || !currentId) return;
    // 快速切图 / 拖动阈值时，先发的请求会晚于本次返回：不设守卫的话
    // 会把另一张图的结果写进当前面板（再点「应用」就操作到了错误素材）。
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setSim((s) => ({ ...s, loading: true, error: '' }));
      api
        .similarTo(currentId, sim.minCos)
        .then((r) => {
          if (!cancelled) setSim((s) => ({ ...s, items: r.items, loading: false }));
        })
        .catch((err) => {
          if (!cancelled) setSim((s) => ({ ...s, loading: false, error: (err as Error).message }));
        });
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sim.open, sim.minCos, currentId]);

  /* ------- 归属文件夹：信息面板展开时才拉（列表接口不返回，避免每行多一次 JOIN） ------- */
  useEffect(() => {
    if (!currentId || !infoOpen) return;
    let cancelled = false;
    api
      .imageFolders(currentId)
      .then((r) => {
        if (!cancelled) setImgFolders(r.folders);
      })
      .catch(() => {
        if (!cancelled) setImgFolders([]);
      });
    return () => {
      cancelled = true;
    };
  }, [currentId, infoOpen]);

  /**
   * 切图：只做「立刻要看到」的事（重置视图、换垫底图、滚胶片条）。
   * 标记已看 / 标注数 / 评论数这些角标数据以前也在这里一起发：
   * 每翻一张就是 4 个并发请求，主图解码正需要带宽和主线程时全被它们占了。
   * 现在延后 800ms —— 连按方向键一路翻过去时，中间的图根本不必发请求。
   */
  useEffect(() => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    setEditor(null); // 切图时退出编辑，避免把上一张的裁切框/调色参数套到新图
    setMoreOpen(false);
    setAnnoMode(false);
    setCommentsOpen(false);
    setCtxMenu(null);
    const cur = items[indexRef.current];
    if (!cur) return;
    let cancelled = false;
    // 换图：先让缩略图垫底，等新图解码完再撤
    setImgLoaded(false);
    setPreviewFailed(false);
    setHq(false); // 新图先用 1920 的预览图，放大到 1.4 倍以上才去拉原图
    // 换图时取消未完成的「按住看原图」，否则松手会把上一张的原图状态带到新图
    setPeek(false);
    setPeekHeld(false);
    peekOnRef.current = false;
    if (peekTimerRef.current) {
      window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
    setBackdropSrc(cur.thumbUrl ? BASE + cur.thumbUrl : '');
    setAiDesc(null);
    /**
     * 这些数据是「按上一张的 id」查出来的，且请求被延后 800ms：
     * 不清空的话，切图后至少 0.8 秒（请求失败则一直）显示上一张的角标与文件夹。
     */
    setAnnoCount(0);
    setCmtCount(0);
    setImgFolders([]);
    setTagInput('');
    // 缩略图条滚到当前项
    stripRef.current
      ?.querySelector<HTMLElement>(`[data-thumb="${cur.id}"]`)
      ?.scrollIntoView({ inline: 'center', block: 'nearest' });
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      api
        .markViewed(cur.id)
        .then((r) => {
          if (!cancelled) onViewed?.(r.item);
        })
        .catch(quiet);
      // 标注 / 评论数量：给按钮上的数字角标用（顺带预热，点开面板更快）
      api
        .annotations(cur.id)
        .then((r) => {
          if (!cancelled) setAnnoCount(r.items.length);
        })
        .catch(quiet);
      api
        .comments(cur.id)
        .then((r) => {
          if (!cancelled) setCmtCount(r.comments.length);
        })
        .catch(quiet);
    }, 800);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId]);

  /* AI 描述只在信息面板展开时才读：收着的时候没人看得到，白白多一条请求 */
  useEffect(() => {
    if (!currentId || !infoOpen) return;
    let cancelled = false;
    api
      .aiDesc(currentId)
      .then((d) => {
        if (!cancelled && d?.description) setAiDesc(d);
      })
      .catch(quiet);
    return () => {
      cancelled = true;
    };
  }, [currentId, infoOpen]);

  /**
   * 翻页预取：大图看的是服务端 1920 预览图，磁盘上没缓存时一张要现解码+编码几百毫秒。
   * 翻到第 N 张时把 N±1 张插进预取队列并下载字节，下一张基本就是命中缓存。
   * 只取上下各一张 —— 取太多会把队列排满，反而拖慢当前这张。
   */
  useEffect(() => {
    const i = indexRef.current;
    const around = [items[i + 1], items[i - 1]].filter(Boolean);
    if (!around.length) return;
    // 导航池补全时 items 会换数组但邻居没变：同一组只预取一次
    const sig = around.map((x) => x.id).join(',');
    if (sig === prefetchSigRef.current) return;
    prefetchSigRef.current = sig;
    api.warmPreviews(around.map((x) => x.id)).catch(quiet);
    for (const it of around) downloadPreview(it, { decode: true });
  }, [currentId, items]);

  /* ------- 预加载前后各一张：切换时先有画面，清晰版随后补齐 -------
   * 只预加载图像（视频/音频的 url 丢给 Image 只会白白请求一遍 404/大文件），
   * 并且连按方向键时把上一轮的请求取消掉，不然一次翻十张会在后台压十条下载。
   * 以前预加载的是原图：连翻几张就是几个 MB 同时下载，反而把用户正看的这张挤慢了。
   * 现在缩略图 + 预览图各预一份：缩略图保证「立刻有画面」，预览图保证换过去就是清晰的。 */
  useEffect(() => {
    const preloaded: HTMLImageElement[] = [];
    // 前后各 3 张：方向键连按、或者直接点胶片条附近那几张都能立刻出图；
    // 再远就交给悬停预取（见 preview-prefetch），不然一次开一张图会顺带生成十几张。
    const near: (typeof items)[number][] = [];
    for (let d = 1; d <= 3; d++) {
      if (items[index + d]) near.push(items[index + d]);
      if (items[index - d]) near.push(items[index - d]);
    }
    for (const it of near) {
      if (!it) continue;
      const kind = it.mediaKind || 'image';
      // RAW / 设计稿的预览图同样来自内嵌 JPEG，翻页前一起预取，换过去立刻有画面
      if (!['image', 'gif', 'raw', 'design'].includes(kind)) continue;
      const thumb = new Image();
      thumb.src = BASE + (it.thumbUrl || it.url);
      preloaded.push(thumb);
      const pv = new Image();
      // 必须和主图完全同一个 URL（含 ?v=），否则预加载进的是另一份缓存，点开还要再请求
      pv.src = `${BASE}${it.previewUrl || `/api/images/${it.id}/preview`}`;
      preloaded.push(pv);
    }
    return () => {
      // src='' 会中止尚未完成的请求（Chrome/Electron 有效），已缓存的不受影响
      for (const img of preloaded) img.src = '';
    };
  }, [index, items]);

  /* ------- 放大到 1.4 倍以上才去拉原图 -------
   * 1920 的预览图在 1.4 倍内还够看，再往上就明显糊；而浏览状态下把 20MB 的原图
   * 拉进来既慢又占内存。hq 一旦为 true 就不再退回（已经加载好了，没必要再来一次）。 */
  useEffect(() => {
    if (zoom > 1.4 && !hq) setHq(true);
  }, [zoom, hq]);

  /* ------------------------------ 右键菜单 ------------------------------ */
  // 点击任意处 / Esc / 滚动 / 窗口变化时关闭（滚动不关会悬空错位）
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && ctxRef.current?.contains(e.target)) return;
      setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null);
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu]);

  // 按菜单实际尺寸收进视口：靠右往左收、靠底往上收
  useLayoutEffect(() => {
    const el = ctxRef.current;
    if (!ctxMenu || !el) return;
    const r = el.getBoundingClientRect();
    el.style.left = `${Math.max(6, Math.min(ctxMenu.x, window.innerWidth - r.width - 6))}px`;
    el.style.top = `${Math.max(6, Math.min(ctxMenu.y, window.innerHeight - r.height - 6))}px`;
  }, [ctxMenu]);

  /* --------------------------- 缩放（鼠标位置为锚点） --------------------------- */
  const zoomAt = useCallback((clientX: number, clientY: number, factor: number) => {
    const z = zoomRef.current;
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z * factor));
    if (Math.abs(next - z) < 0.001) return;
    const o = offsetRef.current;
    const rect = bodyRef.current?.getBoundingClientRect();
    const cx = clientX - ((rect?.left || 0) + (rect?.width || 0) / 2);
    const cy = clientY - ((rect?.top || 0) + (rect?.height || 0) / 2);
    const k = next / z;
    setZoom(next);
    setOffset(next <= 1.001 ? { x: 0, y: 0 } : { x: cx - (cx - o.x) * k, y: cy - (cy - o.y) * k });
  }, []);

  const resetZoom = useCallback(() => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  /* --------------------- 滚轮：Ctrl 缩放，普通滚轮切换图片 --------------------- */
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      // 调色台是独立界面，滚轮只归它自己（缩放预览 / 滚动面板），不能切换图片
      if (colorRoomRef.current) return;
      const t = e.target as HTMLElement | null;
      /**
       * 只有**图片舞台**上的滚轮才翻页 / 缩放。
       * 之前的写法是「排除一串类名」，底部缩略图条、信息栏、顶栏工具条一旦
       * 漏在名单外，轮子事件就从它们冒泡到 .lightbox 被当成「翻下一张」——
       * 用户滚缩略图条结果画面跳走了。这里反过来做白名单：舞台之外的滚轮一律不管，
       * 以后新加任何浮层都不会再犯这个错。
       */
      if (!t?.closest?.('.lightbox-body')) return;
      // 舞台里也有不该翻页的区域：左右箭头、缩放条、相似面板、视频/PDF 控件
      if (t.closest('.lightbox-nav, .lightbox-zoom, .lb-sim-panel, .mv-wrap, .lb-more-menu, .modal-backdrop')) return;
      // 通用兜底：轮子悬在任何**还能继续滚**的容器上时，把滚动留给它自己。
      if (scrollsUnder(t, e.deltaY)) return;
      // 编辑 / 标注期间禁止缩放：CropOverlay 与标注图层都用「测出来的显示尺寸」换算坐标，
      // 缩放后 frame 不会更新 → 看到的框和实际裁的区域、标注落点全部错位。
      if (editorRef.current || annoRef.current) {
        if (e.ctrlKey || e.metaKey) e.preventDefault(); // 也别让 Chromium 整体缩放页面
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault(); // 阻止浏览器整体缩放
        zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.15 : 1 / 1.15);
        return;
      }
      const now = Date.now();
      if (now < wheelLock.current) return;
      const delta = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY; // 行模式归一化
      wheelAcc.current += delta;
      if (Math.abs(wheelAcc.current) < 40) return;
      const next = indexRef.current + (wheelAcc.current > 0 ? 1 : -1);
      wheelAcc.current = 0;
      if (next < 0 || next >= items.length) return;
      wheelLock.current = now + 220;
      onIndex(next);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [items.length, onIndex, zoomAt]);

  /* ---------------------------- 幻灯片自动播放 ---------------------------- */
  useEffect(() => {
    if (!playing || items.length < 2) return;
    const timer = window.setInterval(() => {
      const i = indexRef.current;
      onIndex(i + 1 >= items.length ? 0 : i + 1);
    }, slideSec * 1000);
    return () => window.clearInterval(timer);
  }, [playing, slideSec, items.length, onIndex]);

  /** 播放时界面自动隐藏：鼠标一动就出来 2.5 秒 */
  const pokeChrome = useCallback(() => {
    if (!playing) return;
    setChrome(true);
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setChrome(false), 2500);
  }, [playing]);

  useEffect(() => {
    if (!playing) {
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
      setChrome(true);
      return;
    }
    setChrome(false);
    pokeChrome();
  }, [playing, pokeChrome]);

  // 预览期间锁定底层页面滚动（滚轮用于切换/缩放）
  useEffect(() => {
    const content = document.querySelector('.content') as HTMLElement | null;
    const prev = content?.style.overflow || '';
    // overflow:hidden 期间浏览器可能把滚动位置夹到 0（内容高度暂时算不出来时），
    // 恢复时再写回打开前的值，否则关掉预览会莫名回到顶部/停在空白处
    const prevTop = content?.scrollTop || 0;
    if (content) content.style.overflow = 'hidden';
    return () => {
      if (!content) return;
      content.style.overflow = prev;
      if (Math.abs(content.scrollTop - prevTop) > 1) content.scrollTop = prevTop;
      // overflow 恢复不会触发 scroll/resize，MasonryGrid 缓存的可视区间不会重算，
      // 关闭预览后网格会停在打开前那一刻（表现像卡死）。手动踢一次 scroll + resize 重测。
      content.dispatchEvent(new Event('scroll'));
      window.dispatchEvent(new Event('resize'));
    };
  }, []);

  /* -------------------------------- 键盘快捷键 -------------------------------- */
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        if (e.key === 'Escape') (e.target as HTMLElement).blur();
        return; // 输入标签时不要触发快捷键
      }
      // 调色台打开时快捷键全交给它自己处理，别在背后切图/缩放
      if (colorRoomRef.current) return;
      // 工具箱 / 对比图层在最上面：Esc 与方向键属于它们，别顺手把灯箱也关了
      if (document.querySelector('.tk-backdrop, .cmp-overlay')) return;
      // 标注模式：ESC 只退出标注，不关预览、不切图
      if (annoRef.current) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setAnnoMode(false);
        }
        return;
      }
      // 编辑模式下：ESC 只退出编辑，方向键不切图（避免丢掉未保存的裁切）
      if (editorRef.current) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setEditor(null);
        }
        return;
      }
      const i = indexRef.current;
      if (e.key === 'Escape') {
        // 菜单开着时先收菜单（和系统菜单一致），再退播放，最后才关大图
        if (ctxMenu) {
          setCtxMenu(null);
        } else if (moreOpen || rotOpen) {
          setMoreOpen(false);
          setRotOpen(false);
        } else if (playing) setPlaying(false);
        else onClose();
      } else if (e.key === 'ArrowLeft') {
        onIndex(Math.max(0, i - 1));
      } else if (e.key === 'ArrowRight') {
        onIndex(Math.min(itemsRef.current.length - 1, i + 1));
      } else if (e.key === ' ') {
        e.preventDefault();
        // 空格是「快速预览」的开关：可播放的媒体仍是播放/暂停，静态图直接退出预览
        const kind = itemsRef.current[i]?.mediaKind || 'image';
        if (kind === 'video' || kind === 'audio') setPlaying((p) => !p);
        else onClose();
      } else if (e.key === '+' || e.key === '=') {
        const r = bodyRef.current?.getBoundingClientRect();
        zoomAt((r?.left || 0) + (r?.width || 0) / 2, (r?.top || 0) + (r?.height || 0) / 2, 1.25);
      } else if (e.key === '-') {
        const r = bodyRef.current?.getBoundingClientRect();
        zoomAt((r?.left || 0) + (r?.width || 0) / 2, (r?.top || 0) + (r?.height || 0) / 2, 1 / 1.25);
      } else if (e.key === '0') {
        resetZoom();
      } else if (/^[1-5]$/.test(e.key)) {
        // 1~5 直接打星，再按同一颗清除（Eagle 的手感）
        const cur = itemsRef.current[indexRef.current];
        if (cur) onPatch?.(cur, { rating: cur.rating === Number(e.key) ? 0 : Number(e.key) });
      } else if (e.key === 'i' || e.key === 'I') {
        // 详情抽屉开关（和顶栏「信息」按钮同一个状态）
        setInfoOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [items.length, playing, moreOpen, rotOpen, ctxMenu, onClose, onIndex, resetZoom, zoomAt, onPatch]);

  /* --------------- 编辑：图片渲染矩形测量与调色预览（hooks 需在早退之前） --------------- */
  const measureFrame = useCallback(() => {
    const img = imgRef.current;
    const body = bodyRef.current;
    if (!img || !body) return;
    const ir = img.getBoundingClientRect();
    const br = body.getBoundingClientRect();
    setFrame({ left: ir.left - br.left, top: ir.top - br.top, width: ir.width, height: ir.height });
  }, []);

  // 打开编辑器 / 进入标注 / 窗口尺寸变化 → 重测（图片加载完成也在 onLoad 里补一次）
  // 只在 editor 时测是不够的：标注模式用的是同一个 frame，从来没人给它测量过，
  // 于是标注坐标基于 0×0（或上一次裁切的旧值）换算，落点整体偏移。
  useEffect(() => {
    if (!editor && !annoMode) return;
    const raf = requestAnimationFrame(measureFrame);
    // 进入编辑会把 zoom 复位到 1，而 transform 带过渡动画：rAF 那一帧量到的是过渡中间值，
    // 过渡结束后（>200ms）必须补测一次，否则一开始就是错的基准框。
    const settle = window.setTimeout(measureFrame, 240);
    const onResize = () => measureFrame();
    window.addEventListener('resize', onResize);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(settle);
      window.removeEventListener('resize', onResize);
    };
  }, [editor, annoMode, measureFrame]);

  // 读一次设置：非破坏模式影响保存语义（只记操作链 vs 写盘），必须在编辑前知道
  useEffect(() => {
    let alive = true;
    api
      .settings()
      .then((s) => {
        if (!alive) return;
        setNdOn(!!s.nonDestructiveEdit);
        if (s.nonDestructiveEdit) setSaveMode('overwrite');
      })
      .catch(() => {
        /* 设置读不到就按默认（写盘）处理，不阻断看图 */
      });
    return () => {
      alive = false;
    };
  }, []);

  // 「更多」菜单：点页面任意处关闭（菜单内部阻止冒泡，避免点菜单项时先被关掉）
  useEffect(() => {
    if (!moreOpen) return;
    const close = () => setMoreOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [moreOpen]);

  // 旋转方向菜单同理
  useEffect(() => {
    if (!rotOpen) return;
    const close = () => setRotOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [rotOpen]);

  // 详情折叠状态持久化
  useEffect(() => {
    localStorage.setItem('tuku:lb-info', infoOpen ? '1' : '0');
  }, [infoOpen]);


  /* 焦点检测 / 换比例重置选框这两个 hook 必须待在「item 为空就 return」之前：
   * 早退之后再调 hook，hook 数量会随渲染变化，React 直接抛
   * 「Rendered more hooks than during the previous render」把整个大图打崩。
   * 依赖项一律用可选链，runCropFocus 里再自己守一次 item。 */
  const imageAspect = item && item.width && item.height ? item.width / item.height : 1;
  const cropRatio = cropRatioStr(crop);
  /* 焦点检测：与批量裁切台同一个接口。序号令牌保证连点/切图时旧结果不会回填 */
  const focusSeq = useRef(0);
  const runCropFocus = async () => {
    if (!item) return;
    const my = ++focusSeq.current;
    setCropFocusBusy(true);
    try {
      const r = await api.imageFocus(item.id, cropFocusRatio(crop, imageAspect));
      if (my === focusSeq.current && r?.rect) setCropRect(r.rect);
    } catch {
      /* 检测失败就保持居中，不打断用户 */
    } finally {
      if (my === focusSeq.current) setCropFocusBusy(false);
    }
  };

  // 换比例 / 换图 / 打开面板：选框回到居中最大；勾了自动焦点就再找一次主体
  useEffect(() => {
    if (!item || editor !== 'crop') return;
    setCropRect(initialRect(cropRatio, imageAspect));
    if (crop.autoFocus) void runCropFocus();
    // 只在比例变化时重置：拖选框不该被拉回
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cropRatio, item?.id, editor]);

  if (!item) return null;

  /** 图片走原有的缩放/裁切/调色管线；GIF 及其它媒体交给 MediaViewer 播放 */
  const isImage = (item.mediaKind || 'image') === 'image';
  const isAnnotatable = isImage;

  /* 主图地址：默认走 1920 的预览图（300~550KB，磁盘命中时 3ms 就能开始解码），
   * 只有「调色台要读原始像素」「放大看细节」「预览图缺失」这三种情况才加载原图。
   * 以前一律加载原图，6000×4000 的 20MB JPG 光解码就要一两秒，这就是模糊的来源。 */
  // 带文件版本号（DTO 里给的）：同一张图重复打开直接命中浏览器缓存，不走条件请求
  const previewUrl = `${BASE}${item.previewUrl || `/api/images/${item.id}/preview`}`;
  /* HEIC/HEIF：Chromium 解不了原文件，原图地址拉下来只会是一张破图。
   * 格式转换新增的 TGA/JP2/JXL/PSD/EXR/PNM… 同理：这些图只停在服务端生成的预览图上，
   * 否则放大到 1.4 倍切原图时会直接黑屏。 */
  const isHeif = /\.(heic|heif|hif)$/i.test(item.title || '');
  const canShowOriginal =
    !isHeif &&
    [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/avif',
      'image/gif',
      'image/bmp',
      'image/x-icon',
      'image/svg+xml',
    ].includes(String(item.mime || '').toLowerCase());
  const wantOriginal = colorRoom || hq || previewFailed || peek;
  const mainSrc = wantOriginal && canShowOriginal ? item.url : previewUrl;

  /* 这张图的主色板：优先用导入时 MMCQ 提取的 palette，缺失时退回单一主色 */
  const paletteColors = (() => {
    const list = (item.palette || []).map((c) => c.h).filter((h) => /^#[0-9a-f]{6}$/i.test(h));
    if (list.length) return list.slice(0, 12);
    return item.dominant && /^#[0-9a-f]{6}$/i.test(item.dominant) ? [item.dominant] : [];
  })();
  const safeName = (t: string) =>
    t.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60) || 'palette';

  /* ---------------------- 编辑：打开 / 关闭 / 保存 ---------------------- */
  /**
   * 抠图：mode='ai' 走 U-2-Net 人像分割（要模型），mode='flat' 走纯底图抠图（零模型）。
   * AI 模型没装时后端回 409，这里顺手把下载挂上，免得用户还要自己去设置页找。
   */
  const runCut = async (mode: 'ai' | 'flat') => {
    // AI 抠图要吃内存（1024² 输入 + 常驻权重）：不够时先把话说清楚，别让用户等一次 OOM
    if (mode === 'ai' && !(await ensureHardware('matting'))) return;
    setMatting(true);
    try {
      // 先问一句模型在不在：没下载就直接开始下载并引导，不做一次注定失败的请求
      if (mode === 'ai') {
        const st = await api.mattingStatus();
        if (!st.downloaded) {
          if (!st.downloading) void api.mattingInstall().catch(() => undefined);
          onChangeToast?.(
            st.downloading
              ? i18n.t('k22bd90cd')
              : i18n.t('k739d4b9e')
          );
          return;
        }
      }
      const r = await api.removeBackground(item.id, mode);
      if (!r.ok) {
        onChangeToast?.(i18n.t('kaa4e8014', { p0: r.reason || i18n.t('kf91d273b') }));
        return;
      }
      // 后端发现前景占比异常时会给 warning：别把废图说成「成功」
      if (r.warning) onChangeToast?.(i18n.t('kbf0222c1', { p0: r.warning }));
      else if (mode === 'flat') onChangeToast?.(i18n.t('kcd301d2a', { p0: Math.round((r.coverage || 0) * 100) }));
      else onChangeToast?.(i18n.t('k65c6538b'));
    } catch (err) {
      const msg = (err as Error).message || '';
      if (mode === 'ai' && /模型|下载/.test(msg)) {
        // 缺模型：顺手开始后台下载，并告诉用户下完再来
        void api.mattingInstall().catch(() => undefined);
        onChangeToast?.(i18n.t('k739d4b9e'));
      } else {
        onChangeToast?.(i18n.t('kaa4e8014', { p0: msg }));
      }
    } finally {
      setMatting(false);
    }
  };

  const openEditor = (mode: 'crop' | 'color') => {
    setCrop(defaultCropControls('free'));
    setCropRect({ x: 0, y: 0, w: 1, h: 1 });
    setAdjust(ADJUST_DEFAULTS);
    setSample(null);
    // 另存副本默认落在原图所在目录，省一次选择
    setTargetDir((d) => d || dirOfPath(item.path || ''));
    // 调色走独立的全屏调色台，不再在预览界面上就地展开
    if (mode === 'color') {
      setColorRoom(true);
      return;
    }
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    setEditor('crop');
  };

  const saveOpts: EditSaveOptions =
    saveMode === 'copy' ? { saveMode: 'copy', targetDir: targetDir.trim(), addToLibrary } : { saveMode: 'overwrite' };

  const closeEditor = () => {
    setEditor(null);
    setSaving(false);
  };

  const patchCrop = (p: Partial<CropControlState>) => setCrop((s) => ({ ...s, ...p }));
  const cropOut = cropOutputSize(crop);
  // 选框在原图像素上的实际尺寸（「不进行调整」时这就是输出尺寸）
  const cropPixels = {
    w: Math.round(cropRect.w * (item.width || 0)),
    h: Math.round(cropRect.h * (item.height || 0)),
  };

  /** 覆盖原图是不可逆写回：值得一次确认（副本模式、非破坏模式都不用问） */
  const confirmOverwrite = async (what: string) => {
    if (saveMode === 'copy' || ndOn) return true;
    return confirmDialog(i18n.t('kfe3ef80e', { p0: what }));
  };

  const saveCrop = async () => {
    if (saveLockRef.current || saving) return;
    // 先同步上锁再等确认：确认框还开着时第二次点击必须被挡掉
    saveLockRef.current = true;
    setSaving(true);
    try {
      if (!(await confirmOverwrite(i18n.t('k096cbe88')))) return;
      const r = await api.cropImage(item.id, {
        ratio: cropRatio,
        rect: cropRect,
        outWidth: cropOut?.w,
        outHeight: cropOut?.h,
        ...saveOpts,
      });
      if (r.item) onReplaceItem(r.item); // 另存且未入库时 item 为 null，原图没变不用刷新
      // 按比例裁切会先找主体；没找到主体就走了居中，得告诉用户为什么裁在这里
      const focusNote = r.focus === 'center' ? i18n.t('k28eb42ad') : '';
      onChangeToast?.(
        r.nonDestructive
          ? i18n.t('ke150f6a7', { p0: focusNote })
          : r.copied
            ? i18n.t('k4fecd910', { p0: r.savedPath, p1: r.note || '', p2: focusNote })
            : i18n.t('k16c36af2', { p0: focusNote })
      );
      closeEditor();
    } catch (err) {
      onChangeToast?.(i18n.t('k500c14f8', { p0: (err as Error).message || i18n.t('k974e7484') }));
    } finally {
      saveLockRef.current = false;
      setSaving(false);
    }
  };

  const saveAdjust = async () => {
    if (saveLockRef.current || saving) return;
    // 与裁切同一把锁：调色写回原图同样是不可逆操作
    saveLockRef.current = true;
    setSaving(true);
    try {
      if (!(await confirmOverwrite(i18n.t('k9e368d03')))) return;
      const r = await api.adjustImage(item.id, { ...adjust, ...saveOpts });
      if (r.item) onReplaceItem(r.item);
      onChangeToast?.(
        r.nonDestructive
          ? i18n.t('k29663fae')
          : r.copied
            ? i18n.t('k3caa37e1', { p0: r.savedPath, p1: r.note || '' })
            : i18n.t('kb7526bb4')
      );
      setColorRoom(false);
    } catch (err) {
      onChangeToast?.(i18n.t('ke73916ce', { p0: (err as Error).message || i18n.t('k974e7484') }));
    } finally {
      saveLockRef.current = false;
      setSaving(false);
    }
  };

  const addTag = () => {
    const value = tagInput.trim();
    if (!value) return;
    if (!item.tags.includes(value)) onSaveTags(item, [...item.tags, value]);
    setTagInput('');
  };

  /** 物理旋转 90° 并保存到原文件 */
  const rotate = async (dir: 'cw' | 'ccw') => {
    if (rotating) return;
    setRotating(dir);
    try {
      const r = await api.rotateImage(item.id, dir);
      onReplaceItem(r.item);
      if (r.nonDestructive) {
        onChangeToast?.(i18n.t('k29663fae'));
      }
    } catch (err) {
      onChangeToast?.(i18n.t('k9410e943', { p0: (err as Error).message || i18n.t('k974e7484') }));
    } finally {
      setRotating(null);
    }
  };

  /* ------------------------------ 拖拽平移（放大后） ------------------------------ */
  // 拖拽期间每帧 mousemove 都 setState 会让整个 Lightbox（顶栏/缩略图条/侧栏）跟着重渲。
  // 改为：拖拽中只更新 offsetRef 并直写 img 的 transform（跳过 React），松手时一次性同步 state。
  const applyTransform = () => {
    const el = imgRef.current;
    if (!el) return;
    const o = offsetRef.current;
    el.style.transform = `translate(${o.x}px, ${o.y}px) scale(${zoomRef.current})`;
  };
  const onMouseDown = (e: React.MouseEvent) => {
    if (editorRef.current) return; // 编辑中拖拽用于调框，不触发缩放平移
    if (annoMode) return; // 标注时拖拽是画框，不移动图片
    if (zoomRef.current <= 1.001) return;
    dragRef.current = { x: e.clientX, y: e.clientY, ox: offsetRef.current.x, oy: offsetRef.current.y };
    draggedRef.current = false;
    setDragging(true);
  };
  const onMouseMove = (e: React.MouseEvent) => {
    pokeChrome();
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) draggedRef.current = true;
    offsetRef.current = { x: d.ox + dx, y: d.oy + dy };
    if (imgRef.current) imgRef.current.style.transition = 'none';
    applyTransform();
  };
  const endDrag = () => {
    const wasDragging = !!dragRef.current;
    dragRef.current = null;
    if (wasDragging) {
      setOffset({ ...offsetRef.current }); // 一次重渲把最终位置同步进 state
      if (imgRef.current) imgRef.current.style.transition = '';
    }
    setDragging(false);
  };
  const onBodyClick = (e: React.MouseEvent) => {
    // 提示条是按钮：点它只切换原图，不能顺带把灯箱关掉
    if ((e.target as HTMLElement | null)?.closest?.('.lightbox-peek-hint')) return;
    // 按住看原图松手后的那一次 click 不算「点空白关闭」
    if (peekSwallowRef.current) {
      peekSwallowRef.current = false;
      return;
    }
    // 拖拽平移结束时不要误关
    if (draggedRef.current) {
      draggedRef.current = false;
      return;
    }
    if (editorRef.current || annoMode) return; // 编辑/标注中点击画面不关闭查看器
    if (playing) return; // 播放中点击不关闭
    onClose();
  };
  const toggleZoom = (e: React.MouseEvent) => {
    if (editorRef.current || annoMode) return;
    if (zoomRef.current > 1.001) resetZoom();
    else zoomAt(e.clientX, e.clientY, 2.5);
  };

  /* ---------------------- 按住看原图 ----------------------
   * 预览图是 1920 的，核对真原图（是否被压坏、细节还在不在）时不值得先双击放大。
   * 按住 180ms 才切，避免单击/双击被误判成按住；松手立刻回预览。
   * 已放大（>1）时按下是拖拽平移，编辑/标注/HEIF 各有自己的交互，都不抢这个手势。 */
  const peekAvailable =
    isImage && !hq && !previewFailed && canShowOriginal && !editor && !annoMode && zoom <= 1.001;
  // 已经锁定原图时不再启动按住手势：否则松手会把按钮锁定的原图也一并关掉
  const canPeek = peekAvailable && !peek;
  const peekStart = () => {
    if (!canPeek) return;
    if (peekTimerRef.current) window.clearTimeout(peekTimerRef.current);
    peekTimerRef.current = window.setTimeout(() => {
      peekTimerRef.current = null;
      peekOnRef.current = true;
      setPeekHeld(true);
      setPeek(true);
    }, 180);
  };
  const peekEnd = () => {
    if (peekTimerRef.current) {
      window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
    if (!peekOnRef.current) return;
    peekOnRef.current = false;
    setPeekHeld(false);
    setPeek(false);
    // 松手后紧跟的 click 会冒到 body 上关灯箱：标记一次，下个任务自动复位
    peekSwallowRef.current = true;
    window.setTimeout(() => {
      peekSwallowRef.current = false;
    }, 0);
  };
  /** 提示条上的切换：点一下看原图，再点回预览（不必一直按住） */
  const togglePeek = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!peekAvailable && !peek) return;
    peekOnRef.current = false;
    setPeekHeld(false);
    setPeek((v) => !v);
  };

  // 缩略图条：只渲染当前附近的一段
  const from = Math.max(0, Math.min(index - THUMB_WINDOW / 2, items.length - THUMB_WINDOW));
  const to = Math.min(items.length, from + THUMB_WINDOW);
  const strip = items.slice(from, to);

  // 已到 8K+ 才真正没有更高目标；其余情况都让用户自己选增强到哪一档。
  // 用长边/短边判定：竖图 5000×9000 早已超过 8K，旧写法只看 width 会误判成「还能增强」。
  const longSide = Math.max(item.width || 0, item.height || 0);
  const shortSide = Math.min(item.width || 0, item.height || 0);
  const enhanceMaxed = !!isImage && longSide >= 8192 && shortSide >= 4608;
  /** 细节修复模型：不改变分辨率，因此不要求选目标画质（已到 8K 的糊图也能用） */
  const enhanceIsRepair = enhanceModelPick === 'deblur-detail' || enhanceModelPick === 'deblur:nafnet';
  const enhancePickDesc =
    [...enhanceModelList.builtin, ...enhanceModelList.repair, ...enhanceModelList.ai].find(
      (m) => m.id === enhanceModelPick
    )?.desc ||
    enhanceModelList.remote.find((r) => `remote:${r.id}` === enhanceModelPick)?.name ||
    '';
  // 与增强页同一套规则：只列本机真能跑的模型，筛选与分组在 EnhanceDialog 里做
  const openEnhanceDialog = () => {
    // 不再因为「已到最高档」直接拦住：细节修复（去模糊）与分辨率无关，8K 的糊图也要能修
    if (!isImage || enhancing || rotating) return;
    // 画质与模型一起取：模型列表拉不到时下拉框只剩插值档，用户会以为「没有 AI 模型」
    Promise.all([api.enhanceStandards(), api.enhanceModels()])
      .then(([s, m]) => {
        // 档位尺寸按横屏 16:9 定义，竖图必须先转成同向再比较与展示：
        // 1000×1778 的竖图对应 2K = 1440×2560（长边对长边、短边对短边），
        // 否则「2K」会按宽 2560 max() 放大成 2560×4552（11.6MP），4K/8K 同理。
        // 判定与后端 orientTarget + needed <= 1.001 一致：任一维未达标才列出。
        const portrait = (item.height || 0) > (item.width || 0);
        const oriented = (st: EnhanceStandard): EnhanceStandard =>
          portrait
            ? {
                ...st,
                width: Number(st.height),
                height: Number(st.width),
                // 标签里的括号尺寸也要换向，否则选项写着 2K（2560×1440）却输出 1440×2560
                label: String(st.label).replace(
                  /（[^）]*）|\([^)]*\)/,
                  `（${st.height}×${st.width}）`
                ),
              }
            : st;
        const usable = s.standards
          .map(oriented)
          .filter(
            (st) =>
              st.key !== 'custom' &&
              ((item.width || 0) < Number(st.width) || (item.height || 0) < Number(st.height))
          )
          .sort((a, b) => Number(a.width) - Number(b.width));
        setEnhanceStandards(usable);
        setEnhanceTarget(usable[0]?.key || '8k+');
        setEnhanceModelList({
          builtin: m.builtin || [],
          ai: m.ai || [],
          repair: m.repair || [],
          remote: m.remote || [],
        });
        // 默认用设置里的模型；设置指向的模型已不可用（如线上服务被删）时退回自动档
        const wanted = s.config?.model || 'ai-auto';
        const known =
          (m.builtin || []).some((x) => x.id === wanted) ||
          (m.ai || []).some((x) => x.id === wanted && x.available !== false) ||
          (m.repair || []).some((x) => x.id === wanted && x.available !== false) ||
          (m.remote || []).some((x) => `remote:${x.id}` === wanted);
        setEnhanceModelPick(known ? wanted : 'ai-auto');
        setEnhanceOpen(true);
      })
      .catch((err) => onChangeToast?.((err as Error).message));
  };

  const actions = buildLbActions({
    item,
    itemsCount: items.length,
    isImage,
    isAnnotatable,
    enhancing,
    rotating,
    annoCount,
    matting,
    playing,
    showThumbs,
    enhanceMaxed,
    onDownload,
    onChangeToast,
    onSetWallpaper,
    runCut: (mode) => void runCut(mode),
    openEnhanceDialog,
    openToolkit: (tab) => setToolkit(tab),
    openExport: () => setExportOpen(true),
    openConvert: () => setConvertOpen(true),
    openWatermark: () => setWmOpen(true),
    openEditOps: () => setOpsOpen(true),
    openWallpaperPreview: () => setWpPreviewOpen(true),
    openCompare: () => setCmpIds({ left: item.id, right: items[(index + 1) % items.length].id }),
    togglePlay: () => setPlaying((p) => !p),
    toggleThumbs: () => setShowThumbs((v) => !v),
    toggleAnno: () => setAnnoMode((v) => !v),
    resetZoom,
  });
  // 自定义工具栏只列当前这张图真正可用的项
  const visible = actions.filter((a) => a.show !== false);

  return (
    <div
      ref={rootRef}
      className={`lightbox${playing ? ' playing' : ''}${chrome ? '' : ' hide-chrome'}`}
      data-a11y-dialog
      aria-label={i18n.t('k57262ea8', { p0: item.title || i18n.t('k7f0425a8') })}
      onMouseMove={onMouseMove}
      onMouseUp={endDrag}
      onMouseLeave={endDrag}
    >
      <LightboxTopBar
        item={item}
        index={index}
        total={items.length}
        editor={editor}
        colorRoom={colorRoom}
        rotating={rotating}
        enhancing={enhancing}
        isImage={isImage}
        moreOpen={moreOpen}
        rotOpen={rotOpen}
        setMoreOpen={setMoreOpen}
        setRotOpen={setRotOpen}
        commentsOpen={commentsOpen}
        cmtCount={cmtCount}
        infoOpen={infoOpen}
        pinnedActs={pinnedActs}
        acts={actions}
        slideSec={slideSec}
        setSlideSec={setSlideSec}
        onToggleFavorite={() => onToggleFavorite(item)}
        onOpenCrop={() => openEditor('crop')}
        onCloseCrop={closeEditor}
        onOpenColor={() => openEditor('color')}
        onCloseColor={() => setColorRoom(false)}
        onRotate={(dir) => void rotate(dir)}
        onRevealFile={() =>
          revealFile(item.path).catch((err: Error) =>
            onChangeToast?.(i18n.t('k22c7225f', { p0: err.message }))
          )
        }
        onToggleComments={() => setCommentsOpen((v) => !v)}
        onToggleInfo={() => setInfoOpen((v) => !v)}
        onOpenCustomize={() => setTczOpen(true)}
        onClose={onClose}
        onDelete={() => onDelete(item)}
      />

      <div
        className="lightbox-body"
        ref={bodyRef}
        onClick={onBodyClick}
        onMouseDown={onMouseDown}
        onContextMenu={(e) => {
          const t = e.target as HTMLElement | null;
          // 编辑面板 / 标注画布 / 缩略图条 / 顶栏各有自己的交互，别在这些地方抢右键
          if (
            t?.closest?.(
              '.lb-edit-panel, .lightbox-thumbs, .lb-sim-panel, .lightbox-nav, .lightbox-top, .lb-more-menu, .anno-layer, .crop-overlay'
            )
          ) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          setCtxMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        {index > 0 && (
          <button
            className="lightbox-nav prev"
            onClick={(e) => {
              e.stopPropagation();
              onIndex(index - 1);
            }}
          >
            ‹
          </button>
        )}
        {isImage ? (
        <>
          {/* 垫底图：网格里已经请求过的缩略图 / 上一张的预览图，浏览器缓存命中，
              几乎瞬间就有画面，清晰版解码完再盖上来。 */}
          {!imgLoaded && backdropSrc && (
            <img
              // 垫底的是 640 缩略图要多糊（遮住像素块），是 1920 预览图就少糊一点
              className={`lightbox-blur${backdropSrc.includes('-pv.') ? ' is-hd' : ''}`}
              src={backdropSrc}
              alt=""
              aria-hidden
              draggable={false}
            />
          )}
          <img
            key={item.id}
            ref={(el) => {
              imgRef.current = el;
              // 主图优先级拉到最高：灯箱一打开还会顺带请求胶片条那几十张缩略图，
              // 不声明优先级时主图会被排在后面，正是「大图迟迟不出来」的一段
              if (el) el.setAttribute('fetchpriority', 'high');
            }}
            src={mainSrc}
            alt={item.title}
            decoding="async"
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={toggleZoom}
            // 按住看原图：只在这个手势可用的状态下才挂副作用（见 peekStart）
            onPointerDown={peekStart}
            onPointerUp={peekEnd}
            onPointerLeave={peekEnd}
            onPointerCancel={peekEnd}
            onError={() => {
              // 浏览器解不了的格式（HEIC / TGA / JP2 / PSD…），退回原图也只会再破一次
              if (!canShowOriginal) return;
              // 预览图生成失败 / 文件损坏：退回原图，别让灯箱空着
              if (!previewFailed && !hq) setPreviewFailed(true);
            }}
            onLoad={(e) => {
              setImgLoaded(true);
              // 记住「已经显示出来的这张」，放大换原图时拿它垫底，不会闪白
              setBackdropSrc(e.currentTarget.currentSrc || mainSrc);
              measureFrame();
            }}
            draggable={false}
            style={{
              transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
              transformOrigin: 'center center',
              transition: dragging ? 'none' : 'transform 0.16s ease-out',
              cursor: editor
                ? 'default'
                : zoom > 1.001
                  ? dragging
                    ? 'grabbing'
                    : 'grab'
                  : 'zoom-in',
            }}
          />
        </>
        ) : (
          /* 视频 / 音频 / 字体 / PDF / Office / 3D 等交给 MediaViewer 播放或预览 */
          <MediaViewer item={item} onReplaceItem={onReplaceItem} onToast={onChangeToast} />
        )}
        {/* 裁切选框：铺在图片实际渲染区域上 */}
        {editor === 'crop' && frame.width > 0 && (
          <CropOverlay
            frame={frame}
            imageAspect={imageAspect}
            ratio={cropRatio}
            value={cropRect}
            onChange={setCropRect}
          />
        )}
        {/* 标注图层：跟随图片实际渲染矩形，坐标存相对原图比例 */}
        {annoMode && isAnnotatable && (
          <AnnotationLayer
            imageId={item.id}
            imageUrl={item.url}
            frame={frame}
            onCount={(n) => {
              setAnnoCount(n);
              onAnnotCount?.(item.id, n);
            }}
            onToast={onChangeToast}
          />
        )}
        {index < items.length - 1 && (
          <button
            className="lightbox-nav next"
            onClick={(e) => {
              e.stopPropagation();
              onIndex(index + 1);
            }}
          >
            ›
          </button>
        )}
        {zoom > 1.001 && (
          <div className="lightbox-zoom" onClick={(e) => e.stopPropagation()}>
            <span>{Math.round(zoom * 100)}%</span>
            <button onClick={resetZoom}>重置</button>
          </div>
        )}
        {peekAvailable && (
          <button
            type="button"
            className={`lightbox-peek-hint${peek ? ' is-on' : ''}`}
            onClick={togglePeek}
            // 按钮自己拦住指针事件：不能让 body 的拖拽 / 关闭逻辑把它当成「点了空白」
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {peekHeld
              ? i18n.t('k8e3cb3a5')
              : peek
                ? i18n.t('k43a844e4')
                : i18n.t('kfd1e2fff')}
          </button>
        )}
      </div>

      <SimilarPanel
        open={sim.open}
        minCos={sim.minCos}
        items={sim.items}
        loading={sim.loading}
        error={sim.error}
        onMinCos={(v) => setSim((s) => ({ ...s, minCos: v }))}
        onClose={() => setSim((s) => ({ ...s, open: false }))}
        onOpen={(it) => onOpenSimilar?.([item, ...sim.items], it.id)}
      />

      {editor === 'crop' && (
        <CropPanel
          crop={crop}
          cropOut={cropOut}
          cropPixels={cropPixels}
          ndOn={ndOn}
          saveMode={saveMode}
          targetDir={targetDir}
          addToLibrary={addToLibrary}
          busy={cropFocusBusy}
          saving={saving}
          onCropChange={(p) => {
            patchCrop(p);
            if (p.autoFocus) void runCropFocus();
          }}
          onCenter={() => setCropRect(initialRect(cropRatio, imageAspect))}
          onFocus={() => void runCropFocus()}
          onSaveModeChange={(p) => {
            if (p.saveMode !== undefined) setSaveMode(p.saveMode);
            if (p.targetDir !== undefined) setTargetDir(p.targetDir);
            if (p.addToLibrary !== undefined) setAddToLibrary(p.addToLibrary);
          }}
          onReset={() => {
            setCrop(defaultCropControls('free'));
            setCropRect(initialRect('free', imageAspect));
          }}
          onSave={() => void saveCrop()}
          onClose={closeEditor}
        />
      )}

      {showThumbs && !annoMode && items.length > 1 && (
        <FilmStrip
          items={items}
          strip={strip}
          from={from}
          to={to}
          index={index}
          stripRef={stripRef}
          onIndex={onIndex}
        />
      )}

      {/* 全屏调色台：单张调色独立成界面，保存方式与按钮仍走 Lightbox 的逻辑 */}
      {colorRoom && (
        <ColorRoom
          src={item.url}
          title={item.title}
          meta={`${item.width} × ${item.height}`}
          value={adjust}
          onChange={setAdjust}
          sample={sample}
          onSampleChange={setSample}
          busy={saving}
          onClose={() => setColorRoom(false)}
          saveBar={
            <ColorRoomBar
              saveMode={saveMode}
              targetDir={targetDir}
              addToLibrary={addToLibrary}
              saving={saving}
              canSave={!(saveMode === 'overwrite' && isAdjustDefault(adjust))}
              onSaveMode={setSaveMode}
              onTargetDir={setTargetDir}
              onAddToLibrary={setAddToLibrary}
              onReset={() => {
                setAdjust(ADJUST_DEFAULTS);
                setSample(null);
              }}
              onSave={() => void saveAdjust()}
            />
          }
        />
      )}

      {commentsOpen && (
        <CommentsPanel
          imageId={item.id}
          onCount={setCmtCount}
          onClose={() => setCommentsOpen(false)}
          onToast={onChangeToast}
        />
      )}

      <InfoPanel
        item={item}
        library={library}
        // 标注模式下强制收成一行摘要：面板占的高度直接变成画布高度，退出标注后恢复原样
        open={infoOpen && !annoMode}
        onToggle={() => setInfoOpen((v) => !v)}
        isImage={isImage}
        imgFolders={imgFolders}
        setImgFolders={setImgFolders}
        onPatch={onPatch}
        onChangeToast={onChangeToast}
        onFindColor={onFindColor}
        onOpenSource={() => setToolkit('source')}
        onOpenStack={onOpenStack ? () => onOpenStack(item.stackId || item.id) : undefined}
        onOpenFolder={onOpenFolder}
        onGotoPerson={onGotoPerson}
        onSaveTags={onSaveTags}
        tagInput={tagInput}
        setTagInput={setTagInput}
        addTag={addTag}
        paletteColors={paletteColors}
        simOpen={sim.open}
        onToggleSim={() => setSim((s) => ({ ...s, open: !s.open }))}
        aiDesc={aiDesc}
        setAiDesc={setAiDesc}
        aiBusy={aiBusy}
        setAiBusy={setAiBusy}
      />

      {exportOpen && <ExportDialog item={item} onClose={() => setExportOpen(false)} onToast={(m) => onChangeToast?.(m)} />}

      {convertOpen && (
        <FormatConvertDialog
          ids={[item.id]}
          onClose={() => setConvertOpen(false)}
          onToast={onChangeToast}
          // 覆盖模式改了扩展名/尺寸：重新取这一张，灯箱与列表的缩略图一起换新
          onDone={() => {
            void api
              .image(item.id)
              .then((r) => onReplaceItem(r.item))
              .catch(() => {});
          }}
        />
      )}

      <EnhanceDialog
        open={enhanceOpen}
        item={item}
        standards={enhanceStandards}
        target={enhanceTarget}
        onTarget={setEnhanceTarget}
        modelPick={enhanceModelPick}
        onModelPick={setEnhanceModelPick}
        models={enhanceModelList}
        pickDesc={enhancePickDesc}
        isRepair={enhanceIsRepair}
        onClose={() => setEnhanceOpen(false)}
        onConfirm={() => {
          const chosen = enhanceIsRepair ? undefined : enhanceTarget;
          const picked = enhanceModelPick;
          setEnhanceOpen(false);
          onEnhance(item, chosen, picked);
        }}
      />

      {opsOpen && (
        <EditOpsPanel
          item={item}
          onClose={() => setOpsOpen(false)}
          onUpdated={onReplaceItem}
          onToast={(m) => onChangeToast?.(m)}
        />
      )}

      {toolkit && (
        <ImageToolkit
          item={item}
          tab={toolkit}
          onClose={() => setToolkit(null)}
          onToast={(m) => onChangeToast?.(m)}
          onReplaced={(next) => {
            onReplaceItem?.(next);
            onChangeToast?.(i18n.t('ke7fabae5'));
          }}
          // 工具箱里的「格式转换」页签：先关掉工具箱，再把同一个转换弹窗打开
          onConvert={() => {
            setToolkit(null);
            setConvertOpen(true);
          }}
        />
      )}

      {cmpIds && items.length > 1 && (
        <CompareView
          items={items}
          leftId={cmpIds.left}
          rightId={cmpIds.right}
          readOnly
          onClose={() => setCmpIds(null)}
        />
      )}

      {wpPreviewOpen && (
        <WallpaperPreview
          itemId={item.id}
          title={item.title}
          onClose={() => setWpPreviewOpen(false)}
          onApply={(style) => {
            setWpPreviewOpen(false);
            onSetWallpaper(item, style);
          }}
        />
      )}

      <WatermarkStudio
        open={wmOpen}
        ids={[item.id]}
        onClose={() => setWmOpen(false)}
        onToast={onChangeToast}
        onDone={(next) => next && onReplaceItem(next)}
      />

      <ToolbarCustomizer
        open={tczOpen}
        title={i18n.t('k15a52f9e')}
        hint={i18n.t('kfd86e269')}
        all={visible.map((a) => ({ key: a.key, label: a.label }))}
        pinned={pinnedActs}
        defaults={LB_PINNED_DEFAULT}
        onChange={setPinnedActs}
        onClose={() => setTczOpen(false)}
      />

      <LightboxContextMenu
        ctx={ctxMenu}
        item={item}
        ctxRef={ctxRef}
        isImage={isImage}
        rotating={rotating}
        hq={hq}
        isHeif={isHeif}
        onClose={() => setCtxMenu(null)}
        onToggleFavorite={() => onToggleFavorite(item)}
        onOpenCrop={() => openEditor('crop')}
        onOpenColor={() => openEditor('color')}
        onRotate={(dir) => void rotate(dir)}
        onShowOriginal={() => {
          setPreviewFailed(false);
          setHq(true);
        }}
        onToggleInfo={() => setInfoOpen((v) => !v)}
        onSetWallpaper={() => onSetWallpaper(item)}
        onDownload={onDownload ? () => onDownload(item) : undefined}
        onDelete={() => onDelete(item)}
        onToast={onChangeToast}
      />
    </div>
  );
}
