/**
 * 灯箱顶栏：序号 / 文件名、高频编辑（裁切 / 调色 / 旋转）、评论与信息、
 * 用户自己钉到顶栏的常用项、以及「更多」菜单。
 *
 * 菜单内容来自 actions.tsx 的数据表；这里只做布局与展开状态，
 * 所有动作仍由 Lightbox 提供，行为与拆分前一致。
 */
import { Fragment } from 'react';
import type { ImageItem } from '../../types';
import i18n from '../../i18n';
import Select from '../Select';
import { LB_ACTION_GROUPS, type LbAction } from './actions';
import {
  IconClose,
  IconComment,
  IconExpand,
  IconGear,
  IconHeart,
  IconInfo,
  IconMore,
  IconRotateCcw,
  IconRotateCw,
  IconSun,
  IconTrash,
} from '../Icons';

const SLIDE_SECONDS = [3, 5, 10, 20];

export default function LightboxTopBar({
  item,
  index,
  total,
  editor,
  colorRoom,
  rotating,
  enhancing,
  isImage,
  moreOpen,
  rotOpen,
  setMoreOpen,
  setRotOpen,
  commentsOpen,
  cmtCount,
  infoOpen,
  pinnedActs,
  acts,
  slideSec,
  setSlideSec,
  onToggleFavorite,
  onOpenCrop,
  onCloseCrop,
  onOpenColor,
  onCloseColor,
  onRotate,
  onRevealFile,
  onToggleComments,
  onToggleInfo,
  onOpenCustomize,
  onClose,
  onDelete,
}: {
  item: ImageItem;
  index: number;
  total: number;
  editor: null | 'crop';
  colorRoom: boolean;
  rotating: 'cw' | 'ccw' | null;
  enhancing?: boolean;
  isImage: boolean;
  moreOpen: boolean;
  rotOpen: boolean;
  setMoreOpen: (fn: (v: boolean) => boolean) => void;
  setRotOpen: (fn: (v: boolean) => boolean) => void;
  commentsOpen: boolean;
  cmtCount: number;
  infoOpen: boolean;
  pinnedActs: string[];
  acts: LbAction[];
  slideSec: number;
  setSlideSec: (n: number) => void;
  onToggleFavorite: () => void;
  onOpenCrop: () => void;
  onCloseCrop: () => void;
  onOpenColor: () => void;
  onCloseColor: () => void;
  onRotate: (dir: 'cw' | 'ccw') => void;
  onRevealFile: () => void;
  onToggleComments: () => void;
  onToggleInfo: () => void;
  onOpenCustomize: () => void;
  onClose: () => void;
  onDelete: () => void;
}) {
  const visible = acts.filter((a) => a.show !== false);
  const pinned = visible.filter((a) => pinnedActs.includes(a.key));
  // 菜单里剩下的（没被挪到顶栏的），空分组不渲染也不留分隔线
  const menuGroups = LB_ACTION_GROUPS.map((g) => ({
    ...g,
    list: visible.filter((a) => a.group === g.key && !pinnedActs.includes(a.key)),
  })).filter((g) => g.list.length > 0);

  return (
    <div className="lightbox-top" onClick={(e) => e.stopPropagation()}>
      <div className="lb-top-left">
        <span className="lb-counter">
          {index + 1} / {total}
        </span>
        {/* 文件名：之前只有序号，连自己在看哪张都不知道（Eagle / 系统看图都放标题）
            点它在资源管理器里定位（和卡片右键「打开所在文件夹」同一件事，这里更好找） */}
        <span
          className="lb-title is-clickable"
          title={i18n.t('k6d89daf9', { p0: item.title })}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            e.stopPropagation();
            onRevealFile();
          }}
          onClick={onRevealFile}
        >
          {item.title}
        </span>
      </div>

      <div className="lb-top-actions">
        <button
          className={`btn sm${item.favorite ? ' primary' : ''}`}
          onClick={onToggleFavorite}
          title={item.favorite ? i18n.t('kf22cec28') : i18n.t('k05b72da9')}
          aria-pressed={!!item.favorite}
        >
          <IconHeart filled={item.favorite} />
          <span className="lb-txt">{item.favorite ? i18n.t('k934ebd87') : i18n.t('kae336cd0')}</span>
          <span className="lb-txt-short">{item.favorite ? i18n.t('k934ebd87') : i18n.t('kae336cd0')}</span>
        </button>
        <span className="lb-divider" />
        {/* 高频编辑只留三个：裁切 / 调色 / 旋转（左转右转合成一个下拉） */}
        <button
          className={`btn sm${editor === 'crop' ? ' primary' : ''}`}
          title={i18n.t('k61aa5612')}
          disabled={!isImage || !!rotating || !!enhancing}
          onClick={() => (editor === 'crop' ? onCloseCrop() : onOpenCrop())}
        >
          <IconExpand />
          <span className="lb-txt">{i18n.t('k096cbe88')}</span>
          <span className="lb-txt-short">{i18n.t('k096cbe88')}</span>
        </button>
        <button
          className={`btn sm${colorRoom ? ' primary' : ''}`}
          title={i18n.t('k44a93c0b')}
          disabled={!isImage || !!rotating || !!enhancing}
          onClick={() => (colorRoom ? onCloseColor() : onOpenColor())}
        >
          <IconSun />
          <span className="lb-txt">{i18n.t('k9e368d03')}</span>
          <span className="lb-txt-short">{i18n.t('k9e368d03')}</span>
        </button>
        <div className="lb-more-wrap">
          <button
            className={`btn sm${rotOpen ? ' primary' : ''}`}
            title={i18n.t('k605f30a2')}
            aria-expanded={rotOpen}
            disabled={!isImage || !!rotating}
            onClick={() => setRotOpen((v) => !v)}
          >
            <IconRotateCw />
            <span className="lb-txt">{rotating ? i18n.t('k9b5d32d1') : i18n.t('k79b5a656')}</span>
            <span className="lb-txt-short">{rotating ? i18n.t('k9b5d32d1') : i18n.t('k79b5a656')}</span>
            <span className="lb-icon-only">
              <IconRotateCw size={14} />
            </span>
          </button>
          {rotOpen && (
            <div className="lb-more-menu" onMouseDown={(e) => e.stopPropagation()}>
              <button
                className="btn sm ghost"
                title={i18n.t('kef8895c7')}
                onClick={() => {
                  setRotOpen(() => false);
                  onRotate('ccw');
                }}
              >
                <IconRotateCcw /> {i18n.t('kb3852620')}
              </button>
              <button
                className="btn sm ghost"
                title={i18n.t('kcff2412d')}
                onClick={() => {
                  setRotOpen(() => false);
                  onRotate('cw');
                }}
              >
                <IconRotateCw /> {i18n.t('k328a58c6')}
              </button>
            </div>
          )}
        </div>
        <button
          className={`btn sm${commentsOpen ? ' primary' : ''}`}
          title={i18n.t('k375442ad')}
          aria-expanded={commentsOpen}
          onClick={onToggleComments}
        >
          <span className="lb-icon-only">
            <IconComment size={14} />
          </span>
          <span className="lb-txt">{i18n.t('k55374d7b')}{cmtCount > 0 ? ` ${cmtCount}` : ''}</span>
          <span className="lb-txt-short">{i18n.t('k55374d7b')}{cmtCount > 0 ? ` ${cmtCount}` : ''}</span>
        </button>
        <button
          className={`btn sm${infoOpen ? ' lb-on' : ''}`}
          title={i18n.t('kf2afaf4d')}
          aria-expanded={infoOpen}
          onClick={onToggleInfo}
        >
          <span className="lb-icon-only">
            <IconInfo size={14} />
          </span>
          <span className="lb-txt">{i18n.t('kd8c7e04c')}</span>
          <span className="lb-txt-short">{i18n.t('kd8c7e04c')}</span>
        </button>
        <span className="lb-divider" />
        {/* 用户自己挪到顶栏的常用项：由「更多 → 自定义工具栏」控制 */}
        {pinned.map((a) => (
          <button key={a.key} className="btn sm" title={a.title} disabled={a.disabled} onClick={a.run}>
            {a.icon}
            <span className="lb-txt">{a.short ?? a.label}</span>
            <span className="lb-txt-short">{a.short ?? a.label}</span>
          </button>
        ))}
        {/* 其余低频操作留在「更多」，菜单内容同样由上面那张数据表生成 */}
        <div className="lb-more-wrap">
          <button
            className={`btn sm${moreOpen ? ' primary' : ''}`}
            onClick={() => setMoreOpen((v) => !v)}
            title={i18n.t('kec89f68a')}
            aria-expanded={moreOpen}
          >
            <span className="lb-icon-only">
              <IconMore size={14} />
            </span>
            <span className="lb-txt">{i18n.t('k0ec9eaf9')}</span>
            <span className="lb-txt-short">{i18n.t('k0ec9eaf9')}</span>
          </button>
          {moreOpen && (
            <div className="lb-more-menu" onMouseDown={(e) => e.stopPropagation()}>
              {menuGroups.map((g, gi) => (
                <Fragment key={g.key}>
                  {gi > 0 && <div className="lb-more-sep" />}
                  {g.list.map((a) => (
                    <button
                      key={a.key}
                      className="btn sm ghost"
                      title={a.title}
                      disabled={a.disabled}
                      onClick={() => {
                        setMoreOpen(() => false);
                        a.run();
                      }}
                    >
                      {a.icon} {a.label}
                    </button>
                  ))}
                </Fragment>
              ))}
              <div className="lb-more-sep" />
              <div className="lb-more-row">
                <span className="lb-more-label">幻灯片间隔</span>
                <Select
                  className="select-sm"
                  value={slideSec}
                  onChange={(v) => setSlideSec(Number(v))}
                  title={i18n.t('kd07e0032')}
                >
                  {SLIDE_SECONDS.map((s) => (
                    <option key={s} value={s}>
                      {s} 秒
                    </option>
                  ))}
                </Select>
              </div>
              <button
                className="btn sm ghost"
                title={i18n.t('kd37ecc61')}
                onClick={() => {
                  setMoreOpen(() => false);
                  onOpenCustomize();
                }}
              >
                <IconGear size={13} /> 自定义工具栏…
              </button>
            </div>
          )}
        </div>
        <button className="btn sm danger" onClick={onDelete} title={i18n.t('k007a5315')}>
          <IconTrash />
          <span className="lb-txt">{i18n.t('k2f4aaddd')}</span>
          <span className="lb-txt-short">{i18n.t('k2f4aaddd')}</span>
        </button>
      </div>
      {/* 关闭固定在右上角（Eagle / 系统看图的一致位置），不再跟功能按钮挤在一起 */}
      <div className="lb-top-right">
        <button className="btn ghost sm lb-close" onClick={onClose} title={`${i18n.t('k806092ad')} (Esc)`}>
          <IconClose />
          <span className="lb-txt">{i18n.t('kb15d9127')}</span>
          <span className="lb-txt-short">{i18n.t('kb15d9127')}</span>
        </button>
      </div>
    </div>
  );
}
