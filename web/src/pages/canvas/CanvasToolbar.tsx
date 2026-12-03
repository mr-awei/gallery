/**
 * 画布顶部工具条：画布管理、加素材/便签/形状/链接/连线、模板、导出、排列与视图操作。
 *
 * 两个下拉（形状、模板）的开关状态放在这里：它们只影响工具条自身，
 * 外层画布不必为了「点外面收起菜单」多存两个 state。
 */
import { useEffect, useState } from 'react';
import type { CanvasShapeKind } from '../../lib/canvas-board';
import { SHAPE_KINDS } from '../../lib/canvas-board';
import i18n from '../../i18n';
import {
  IconArrowUpRight,
  IconDownload,
  IconExpand,
  IconFolderOpen,
  IconGrid,
  IconLink,
  IconPencil,
  IconPlus,
  IconSquare,
  IconTrash,
  IconType,
} from '../../components/Icons';
import { SHAPE_LABEL_KEYS, ShapeGlyph } from './views';

export default function CanvasToolbar({
  boards,
  activeId,
  hasDoc,
  hasCards,
  canClear,
  selectedCount,
  cardCount,
  cullCount,
  exporting,
  arrowMode,
  tool,
  shapeColor,
  onSwitchBoard,
  onCreateBoard,
  onRenameBoard,
  onDeleteBoard,
  onOpenPicker,
  onPickFolder,
  onAddNote,
  onAddShape,
  onAddLink,
  onToggleArrow,
  onAddTemplate,
  onExport,
  onArrange,
  onFit,
  onRemoveSelected,
  onClear,
  onToggleTool,
}: {
  boards: { id: string; name: string }[];
  activeId?: string;
  hasDoc: boolean;
  hasCards: boolean;
  canClear: boolean;
  selectedCount: number;
  cardCount: number;
  cullCount: number;
  exporting: boolean;
  arrowMode: boolean;
  tool: 'select' | 'pan';
  shapeColor: string;
  onSwitchBoard: (id: string) => void;
  onCreateBoard: () => void;
  onRenameBoard: () => void;
  onDeleteBoard: () => void;
  onOpenPicker: () => void;
  onPickFolder: () => void;
  onAddNote: () => void;
  onAddShape: (kind: CanvasShapeKind) => void;
  onAddLink: () => void;
  onToggleArrow: () => void;
  onAddTemplate: (kind: 'mood' | 'character' | 'competitor' | 'storyboard' | 'journey' | 'swot' | 'kanban') => void;
  onExport: (kind: 'png' | 'pdf') => void;
  onArrange: () => void;
  onFit: () => void;
  onRemoveSelected: () => void;
  onClear: () => void;
  onToggleTool: () => void;
}) {
  /** 工具条里的形状菜单：一次给出全部形状 */
  const [shapeMenu, setShapeMenu] = useState(false);
  const [templateMenu, setTemplateMenu] = useState(false);

  // 形状 / 模板两个下拉互斥：点外面时一起收起，避免两块面板叠在一起
  useEffect(() => {
    if (!shapeMenu && !templateMenu) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest('.cv-toolbar')) return;
      setShapeMenu(false);
      setTemplateMenu(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [shapeMenu, templateMenu]);

  return (
    <div className="cv-toolbar">
      <select
        className="cv-board-select"
        value={activeId ?? ''}
        onChange={(e) => onSwitchBoard(e.target.value)}
        title={i18n.t('k7c3f1a53')}
      >
        {boards.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
      <button type="button" className="cv-icon-btn" onClick={onCreateBoard} title={i18n.t('k7c3f1a54')}>
        <IconPlus size={14} />
      </button>
      <button type="button" className="cv-icon-btn" onClick={onRenameBoard} title={i18n.t('k7c3f1a55')}>
        <IconPencil size={14} />
      </button>
      <button type="button" className="cv-icon-btn" onClick={onDeleteBoard} title={i18n.t('k7c3f1a56')}>
        <IconTrash size={14} />
      </button>
      <span className="cv-tool-sep" />
      <button type="button" className="btn sm primary" onClick={onOpenPicker}>
        <IconPlus size={14} />
        {i18n.t('k7c3f1a30')}
      </button>
      <button type="button" className="btn sm" onClick={onPickFolder}>
        <IconFolderOpen size={14} />
        {i18n.t('k7c3f1a4c')}
      </button>
      <span className="cv-tool-sep" />
      <button type="button" className="cv-icon-btn" title={i18n.t('k7c3f1c07')} onClick={onAddNote}>
        <IconType size={14} />
      </button>
      <div className="cv-template-wrap">
        <button
          type="button"
          className="cv-icon-btn"
          title={i18n.t('k7c3f1c08')}
          onClick={() => {
            setShapeMenu((v) => !v);
            setTemplateMenu(false);
          }}
        >
          <IconSquare size={14} />
        </button>
        {shapeMenu && (
          <div className="cv-shape-menu">
            {SHAPE_KINDS.map((k) => (
              <button
                key={k}
                type="button"
                title={i18n.t(SHAPE_LABEL_KEYS[k])}
                onClick={() => {
                  onAddShape(k);
                  setShapeMenu(false);
                }}
              >
                <svg viewBox="0 0 100 100" style={{ color: shapeColor }}>
                  <ShapeGlyph kind={k} />
                </svg>
              </button>
            ))}
          </div>
        )}
      </div>
      <button type="button" className="cv-icon-btn" title={i18n.t('k7c3f1c09')} onClick={onAddLink}>
        <IconLink size={14} />
      </button>
      <button
        type="button"
        className={`cv-icon-btn${arrowMode ? ' on' : ''}`}
        title={i18n.t('k7c3f1c0a')}
        onClick={onToggleArrow}
      >
        <IconArrowUpRight size={14} />
      </button>
      <div className="cv-template-wrap">
        <button
          type="button"
          className="cv-icon-btn"
          title={i18n.t('k7c3f1c0b')}
          onClick={() => {
            setTemplateMenu((v) => !v);
            setShapeMenu(false);
          }}
        >
          <IconGrid size={14} />
        </button>
        {templateMenu && (
          <div className="cv-template-menu">
            <button type="button" onClick={() => onAddTemplate('mood')}>
              {i18n.t('k7c3f1c10')}
            </button>
            <button type="button" onClick={() => onAddTemplate('character')}>
              {i18n.t('k7c3f1c11')}
            </button>
            <button type="button" onClick={() => onAddTemplate('competitor')}>
              {i18n.t('k7c3f1c12')}
            </button>
            <button type="button" onClick={() => onAddTemplate('storyboard')}>
              {i18n.t('k7c3f1c37')}
            </button>
            <button type="button" onClick={() => onAddTemplate('journey')}>
              {i18n.t('k7c3f1c39')}
            </button>
            <button type="button" onClick={() => onAddTemplate('swot')}>
              {i18n.t('k7c3f1c3f')}
            </button>
            <button type="button" onClick={() => onAddTemplate('kanban')}>
              {i18n.t('k7c3f1c44')}
            </button>
          </div>
        )}
      </div>
      <span className="cv-tool-sep" />
      <button
        type="button"
        className="cv-icon-btn"
        title={i18n.t('k7c3f1c28')}
        disabled={!hasDoc || !!exporting}
        onClick={() => onExport('png')}
      >
        <IconDownload size={14} />
      </button>
      <button
        type="button"
        className="cv-icon-btn cv-text-btn"
        title={i18n.t('k7c3f1c29')}
        disabled={!hasDoc || !!exporting}
        onClick={() => onExport('pdf')}
      >
        PDF
      </button>
      <span className="cv-tool-sep" />
      <button type="button" className="btn sm" disabled={!hasCards} onClick={onArrange}>
        <IconGrid size={14} />
        {i18n.t('k7c3f1a31')}
      </button>
      <button type="button" className="btn sm" disabled={!hasCards} onClick={onFit}>
        <IconExpand size={14} />
        {i18n.t('k7c3f1a32')}
      </button>
      <button type="button" className="btn sm" disabled={!selectedCount} onClick={onRemoveSelected}>
        <IconTrash size={14} />
        {i18n.t('k7c3f1a37')}
      </button>
      <button type="button" className="btn sm" disabled={!canClear} onClick={onClear}>
        {i18n.t('k7c3f1a33')}
      </button>
      <span className="cv-tool-sep" />
      <button
        type="button"
        className={`btn sm${tool === 'pan' ? ' on' : ''}`}
        onClick={onToggleTool}
        title={i18n.t('k7c3f1a3a')}
      >
        {tool === 'pan' ? '✋' : '⬚'} {tool === 'pan' ? i18n.t('k7c3f1a45') : i18n.t('k7c3f1a46')}
      </button>
      <span className="cv-count">
        {cardCount} {i18n.t('k7c3f1a47')}
        {cullCount > 0 ? ` · ${i18n.t('k7c3f1a48')} ${cullCount}` : ''}
      </span>
    </div>
  );
}
