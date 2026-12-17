/**
 * 大图右键菜单：常用操作不用再回顶栏找。
 * portal 到 body（.lightbox 有 backdrop-filter，fixed 子元素会被它当定位基准），
 * 位置收进视口的逻辑仍在 Lightbox 的 layout effect 里，这里只渲染。
 */
import { createPortal } from 'react-dom';
import type { RefObject } from 'react';
import type { ImageItem } from '../../types';
import { BASE, desktop, copyImageToClipboard, copyText, openWith, revealFile } from '../../api';
import i18n from '../../i18n';
import {
  IconCopy,
  IconDownload,
  IconExpand,
  IconFile,
  IconFolder,
  IconHeart,
  IconInfo,
  IconLink,
  IconRotateCcw,
  IconRotateCw,
  IconSun,
  IconTrash,
  IconWallpaper,
} from '../Icons';

export default function LightboxContextMenu({
  ctx,
  item,
  ctxRef,
  isImage,
  rotating,
  hq,
  isHeif,
  onClose,
  onToggleFavorite,
  onOpenCrop,
  onOpenColor,
  onRotate,
  onShowOriginal,
  onToggleInfo,
  onSetWallpaper,
  onDownload,
  onDelete,
  onToast,
}: {
  ctx: { x: number; y: number } | null;
  item: ImageItem;
  ctxRef: RefObject<HTMLDivElement>;
  isImage: boolean;
  rotating: 'cw' | 'ccw' | null;
  hq: boolean;
  isHeif: boolean;
  onClose: () => void;
  onToggleFavorite: () => void;
  onOpenCrop: () => void;
  onOpenColor: () => void;
  onRotate: (dir: 'cw' | 'ccw') => void;
  onShowOriginal: () => void;
  onToggleInfo: () => void;
  onSetWallpaper: () => void;
  onDownload?: () => void;
  onDelete: () => void;
  onToast?: (msg: string) => void;
}) {
  if (!ctx) return null;
  return createPortal(
    <div
      ref={ctxRef}
      className="card-ctx lb-ctx"
      style={{ left: ctx.x, top: ctx.y }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="card-ctx-head" title={item.title}>
        {item.title}
      </div>
      <button
        onClick={() => {
          onClose();
          onToggleFavorite();
        }}
      >
        <IconHeart filled={item.favorite} />
        {item.favorite ? i18n.t('kf22cec28') : i18n.t('kae336cd0')}
      </button>
      {isImage && (
        <>
          <div className="card-ctx-sep" />
          <button
            onClick={() => {
              onClose();
              onOpenCrop();
            }}
          >
            <IconExpand /> {i18n.t('k096cbe88')}
          </button>
          <button
            onClick={() => {
              onClose();
              onOpenColor();
            }}
          >
            <IconSun /> {i18n.t('k9e368d03')}
          </button>
          <button
            disabled={!!rotating}
            onClick={() => {
              onClose();
              onRotate('cw');
            }}
          >
            <IconRotateCw /> {i18n.t('k0d403239')}
          </button>
          <button
            disabled={!!rotating}
            onClick={() => {
              onClose();
              onRotate('ccw');
            }}
          >
            <IconRotateCcw /> {i18n.t('k9b95ba68')}
          </button>
          {!hq && !isHeif && (
            <button
              onClick={() => {
                onClose();
                onShowOriginal();
              }}
            >
              <IconExpand /> 查看原图
            </button>
          )}
        </>
      )}
      <div className="card-ctx-sep" />
      <button
        onClick={async () => {
          onClose();
          try {
            await copyImageToClipboard(`${BASE}${item.downloadUrl || item.url}`);
            onToast?.(i18n.t('kb8183ecf'));
          } catch (err) {
            onToast?.((err as Error).message);
          }
        }}
      >
        <IconCopy /> {i18n.t('k1819ff01')}
      </button>
      <button
        onClick={async () => {
          onClose();
          const ok = await copyText(`${BASE}${item.downloadUrl || item.url}`);
          onToast?.(ok ? i18n.t('k035afe33') : i18n.t('ka2ddaa77'));
        }}
      >
        <IconLink /> {i18n.t('k5f5eb2ec')}
      </button>
      {!!item.path && (
        <>
          <button
            onClick={async () => {
              onClose();
              const ok = await copyText(item.path);
              onToast?.(ok ? i18n.t('kb7074ce6') : i18n.t('ka2ddaa77'));
            }}
          >
            <IconFile /> {i18n.t('k87f5fb6d')}
          </button>
          {desktop?.openWith && (
            <>
              <button
                onClick={() => {
                  onClose();
                  openWith(item.path, 'photoshop').catch((err: Error) => onToast?.(err.message));
                }}
              >
                <IconSun /> Photoshop
              </button>
              <button
                onClick={() => {
                  onClose();
                  openWith(item.path, 'lightroom').catch((err: Error) => onToast?.(err.message));
                }}
              >
                <IconSun /> Lightroom
              </button>
            </>
          )}
          <button
            onClick={() => {
              onClose();
              revealFile(item.path).catch((err: Error) => onToast?.(err.message));
            }}
          >
            <IconFolder /> {i18n.t('kc24fc05a')}
          </button>
        </>
      )}
      <button
        onClick={() => {
          onClose();
          onToggleInfo();
        }}
      >
        <IconInfo /> {i18n.t('kd8c7e04c')}
      </button>
      <button
        onClick={() => {
          onClose();
          onSetWallpaper();
        }}
      >
        <IconWallpaper /> {i18n.t('kb91e3e16')}
      </button>
      {onDownload && (
        <button
          onClick={() => {
            onClose();
            onDownload();
          }}
        >
          <IconDownload /> {i18n.t('kf26ef914')}
        </button>
      )}
      <div className="card-ctx-sep" />
      <button
        className="danger"
        onClick={() => {
          onClose();
          onDelete();
        }}
      >
        <IconTrash /> {i18n.t('k1e96a9c8')}
      </button>
    </div>,
    document.body
  );
}
