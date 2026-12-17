/**
 * 灯箱顶栏 / 「更多」菜单的条目表。
 *
 * 这些按钮以前硬编码在 JSX 里，用户想把常用的挪到顶栏只能提需求；
 * 现在做成数据表 + 自定义面板（ToolbarCustomizer），谁常用谁自己挪。
 * 表只描述「有什么、怎么跑」，不持有任何状态。
 */
import type { ReactNode } from 'react';
import type { ImageItem } from '../../types';
import type { ToolkitTab } from '../ImageToolkit';
import { BASE, copyImageToClipboard, isDesktop, openWith, revealFile } from '../../api';
import i18n from '../../i18n';
import {
  IconClock,
  IconCompare,
  IconCopy,
  IconDownload,
  IconEraser,
  IconFolder,
  IconGlobe,
  IconHighlight,
  IconMonitor,
  IconPause,
  IconPencil,
  IconPlay,
  IconScissors,
  IconSearch,
  IconSliders,
  IconSquare,
  IconStrip,
  IconTool,
  IconType,
  IconWallpaper,
  IconWand,
} from '../Icons';

export type LbAction = {
  key: string;
  label: string;
  short?: string;
  icon: ReactNode;
  title: string;
  run: () => void;
  disabled?: boolean;
  group: 'edit' | 'wall' | 'tool' | 'io' | 'view';
  show?: boolean;
};

export const LB_ACTION_GROUPS: { key: LbAction['group']; name: string }[] = [
  { key: 'edit', name: i18n.t('k95b351c8') },
  { key: 'wall', name: i18n.t('k8e92193d') },
  { key: 'tool', name: i18n.t('k20dce2c6') },
  { key: 'io', name: i18n.t('k98b13cbd') },
  { key: 'view', name: i18n.t('k9c5c5cdb') },
];

export type LbActionCtx = {
  item: ImageItem;
  itemsCount: number;
  isImage: boolean;
  isAnnotatable: boolean;
  enhancing?: boolean;
  rotating: 'cw' | 'ccw' | null;
  annoCount: number;
  matting: boolean;
  playing: boolean;
  showThumbs: boolean;
  enhanceMaxed: boolean;
  onDownload?: (item: ImageItem) => void;
  onChangeToast?: (msg: string) => void;
  onSetWallpaper: (item: ImageItem) => void;
  runCut: (mode: 'ai' | 'flat') => void;
  openEnhanceDialog: () => void;
  openToolkit: (tab: ToolkitTab) => void;
  openExport: () => void;
  openConvert: () => void;
  openWatermark: () => void;
  openEditOps: () => void;
  openWallpaperPreview: () => void;
  openCompare: () => void;
  togglePlay: () => void;
  toggleThumbs: () => void;
  toggleAnno: () => void;
  resetZoom: () => void;
};

export function buildLbActions(ctx: LbActionCtx): LbAction[] {
  const {
    item,
    itemsCount,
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
  } = ctx;

  return [
    {
      key: 'enhance',
      label: enhancing ? i18n.t('k15b69940') : i18n.t('kfd5e4c21'),
      icon: <IconWand />,
      title: enhanceMaxed ? i18n.t('k21418af7') : i18n.t('k650731de'),
      disabled: !isImage || !!rotating || !!enhancing,
      group: 'edit',
      run: () => ctx.openEnhanceDialog(),
    },
    {
      key: 'deblur',
      label: i18n.t('ka652cfaf'),
      icon: <IconHighlight />,
      title: i18n.t('ka652cfaf'),
      disabled: !isImage || !!rotating || !!enhancing,
      group: 'edit',
      // 与卡片、顶栏共用一个弹窗：事件由 App 统一接住，这里不管批量/单张的差别
      run: () => window.dispatchEvent(new CustomEvent('tuku:deblur', { detail: { item } })),
    },
    {
      key: 'edit-ops',
      label: i18n.t('k85a409ea', { p0: item.editOps ? `（${item.editOps}）` : '' }),
      icon: <IconSliders />,
      title: i18n.t('k182f21db'),
      disabled: !isImage || !item.editOps,
      group: 'edit',
      run: () => ctx.openEditOps(),
    },
    {
      key: 'watermark',
      label: i18n.t('ka450c5a3'),
      icon: <IconType />,
      title: i18n.t('kd13b8a67'),
      disabled: !isImage,
      group: 'edit',
      run: () => ctx.openWatermark(),
    },
    {
      key: 'anno',
      label: i18n.t('kd4b7ab9b', { p0: annoCount > 0 ? `（${annoCount}）` : '' }),
      icon: <IconPencil />,
      title: i18n.t('k30141fcd'),
      group: 'edit',
      show: isAnnotatable,
      run: () => {
        ctx.toggleAnno();
        ctx.resetZoom();
      },
    },
    {
      key: 'matte-ai',
      label: matting ? i18n.t('kaea5345b') : i18n.t('kb3faecb7'),
      icon: <IconScissors />,
      title: i18n.t('k6c15e0c5'),
      disabled: !isImage || matting,
      group: 'edit',
      run: () => void ctx.runCut('ai'),
    },
    {
      key: 'matte-flat',
      label: i18n.t('k898dea8a'),
      icon: <IconScissors />,
      title: i18n.t('k30fdfd54'),
      disabled: !isImage || matting,
      group: 'edit',
      run: () => void ctx.runCut('flat'),
    },
    {
      key: 'wallpaper',
      label: i18n.t('k25843df6'),
      icon: <IconWallpaper />,
      title: i18n.t('k1f478968'),
      group: 'wall',
      run: () => ctx.onSetWallpaper(item),
    },
    {
      key: 'wallpaper-preview',
      label: i18n.t('k18d5b5e2'),
      icon: <IconMonitor />,
      title: i18n.t('kf3a181ca'),
      group: 'wall',
      run: () => ctx.openWallpaperPreview(),
    },
    {
      key: 'toolbox',
      label: i18n.t('k30dff965'),
      icon: <IconTool />,
      title: i18n.t('k247c463e'),
      group: 'tool',
      run: () => ctx.openToolkit('info'),
    },
    {
      key: 'ocr',
      label: i18n.t('kb40ee7b3'),
      short: 'OCR',
      icon: <IconType />,
      title: i18n.t('ke2cb0e24'),
      group: 'tool',
      run: () => ctx.openToolkit('ocr'),
    },
    {
      key: 'source',
      label: i18n.t('k87edf025'),
      short: i18n.t('k98e1611e'),
      icon: <IconGlobe />,
      title: i18n.t('k819bb213'),
      group: 'tool',
      show: isImage,
      run: () => ctx.openToolkit('source'),
    },
    {
      key: 'reverse',
      label: i18n.t('k375e3ed7'),
      short: i18n.t('k84ea34ec'),
      icon: <IconSearch />,
      title: i18n.t('ke7ab2ed0'),
      group: 'tool',
      show: isImage,
      run: () => {
        // 搜图面板统一挂在 App 上，这里只派发事件，避免每个页面各存一份弹窗
        window.dispatchEvent(
          new CustomEvent('tuku:reverse-search', {
            detail: { imageId: item.id, title: item.title, previewUrl: `${BASE}${item.thumbUrl}` },
          })
        );
      },
    },
    {
      key: 'versions',
      label: i18n.t('k34c8cf7e'),
      short: i18n.t('kfe2df04a'),
      icon: <IconClock />,
      title: i18n.t('k0708fc3f'),
      group: 'tool',
      run: () => ctx.openToolkit('versions'),
    },
    {
      key: 'inpaint',
      label: i18n.t('k22498c9b'),
      short: i18n.t('kce03b0ad'),
      icon: <IconEraser />,
      title: i18n.t('k9b33234c'),
      group: 'tool',
      show: isImage,
      run: () => ctx.openToolkit('inpaint'),
    },
    {
      key: 'compare',
      label: i18n.t('k29272efa'),
      short: i18n.t('kf5deaa17'),
      icon: <IconCompare />,
      title: i18n.t('k8703f9e7'),
      group: 'tool',
      show: isImage && itemsCount > 1,
      run: () => ctx.openCompare(),
    },
    {
      key: 'download',
      label: i18n.t('kf26ef914'),
      icon: <IconDownload />,
      title: i18n.t('k4d554a90'),
      group: 'io',
      show: !!onDownload,
      run: () => onDownload?.(item),
    },
    {
      key: 'copy',
      label: i18n.t('k1819ff01'),
      short: i18n.t('k79d3abe9'),
      icon: <IconCopy />,
      title: i18n.t('k3f7b25e1'),
      group: 'io',
      run: () => {
        void copyImageToClipboard(item.url).then(
          () => onChangeToast?.(i18n.t('k4fb42e6e')),
          (err: Error) => onChangeToast?.(i18n.t('k2c3115d0', { p0: err.message }))
        );
      },
    },
    {
      key: 'export',
      label: i18n.t('k053a58f4'),
      short: i18n.t('k55405ea6'),
      icon: <IconDownload />,
      title: i18n.t('k9d50ac92'),
      group: 'io',
      show: isImage,
      run: () => ctx.openExport(),
    },
    {
      key: 'convert',
      label: i18n.t('k238b590a'),
      short: i18n.t('k238b590a'),
      icon: <IconTool />,
      title: i18n.t('k18bacbf3'),
      // 归在「工具」组：它和 OCR / 来源 / 版本一样是「对这张图做点什么」，
      // 用户找格式转换时先翻的就是工具箱，而不是导出与文件。
      group: 'tool',
      show: isImage,
      run: () => ctx.openConvert(),
    },
    {
      key: 'to-canvas',
      label: i18n.t('k7c3f1a52'),
      short: i18n.t('k7c3f1a52'),
      icon: <IconSquare />,
      title: i18n.t('k7c3f1a52'),
      group: 'io',
      run: () =>
        window.dispatchEvent(new CustomEvent('tuku:canvas-add', { detail: { ids: [item.id] } })),
    },
    {
      key: 'reveal',
      label: i18n.t('k69c50ffd'),
      icon: <IconFolder />,
      title: i18n.t('k69c50ffd'),
      group: 'io',
      run: () =>
        revealFile(item.path).catch((err: Error) =>
          onChangeToast?.(i18n.t('k22c7225f', { p0: err.message }))
        ),
    },
    {
      key: 'open-default',
      label: i18n.t('kOwDefault'),
      icon: <IconGlobe />,
      title: i18n.t('kOwDefault'),
      group: 'io',
      show: isDesktop,
      run: () =>
        openWith(item.path, 'default').catch((err: Error) => onChangeToast?.(err.message)),
    },
    {
      key: 'open-ps',
      label: i18n.t('kOwPs'),
      icon: <IconPencil />,
      title: i18n.t('kOwPs'),
      group: 'io',
      show: isDesktop,
      run: () =>
        openWith(item.path, 'photoshop').catch((err: Error) => onChangeToast?.(err.message)),
    },
    {
      key: 'open-lr',
      label: i18n.t('kOwLr'),
      icon: <IconSliders />,
      title: i18n.t('kOwLr'),
      group: 'io',
      show: isDesktop,
      run: () =>
        openWith(item.path, 'lightroom').catch((err: Error) => onChangeToast?.(err.message)),
    },
    {
      key: 'slideshow',
      label: playing ? i18n.t('ke30538f0') : i18n.t('k00822dd1'),
      icon: playing ? <IconPause /> : <IconPlay />,
      title: i18n.t('k34a799f3'),
      group: 'view',
      run: () => ctx.togglePlay(),
    },
    {
      key: 'thumbs',
      label: showThumbs ? i18n.t('k53d341ca') : i18n.t('ke0ff25bb'),
      short: i18n.t('k0f088d8f'),
      icon: <IconStrip />,
      title: i18n.t('kd9c2ebfe'),
      group: 'view',
      run: () => ctx.toggleThumbs(),
    },
  ];
}
