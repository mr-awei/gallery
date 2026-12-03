/**
 * 便签 / 形状的样式面板。
 *
 * 它铺在视口层而不是节点内部：节点都在 .cv-stage 的 transform 里，
 * 层级永远压不过工具条，拎出来才能不被遮挡。这里只负责画和回调，位置由外层算好。
 */
import type { CanvasNote, CanvasShape } from '../../lib/canvas-board';
import { SHAPE_KINDS } from '../../lib/canvas-board';
import i18n from '../../i18n';
import {
  NOTE_COLORS,
  NOTE_FONT_SIZES,
  NOTE_SHAPES,
  NOTE_TEXT_COLORS,
  SHAPE_COLORS,
  SHAPE_LABEL_KEYS,
  ShapeGlyph,
} from './views';

export default function StylePanel({
  note,
  shape,
  pos,
  onChangeNote,
  onChangeShape,
}: {
  note: CanvasNote | null;
  shape: CanvasShape | null;
  pos?: { left: number; top: number };
  onChangeNote: (id: string, patch: Partial<CanvasNote>) => void;
  onChangeShape: (id: string, patch: Partial<CanvasShape>) => void;
}) {
  return (
    <div
      className="cv-node-style"
      style={pos}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {note && (
        <>
          <div className="cv-style-sec">
            <span className="cv-style-label">{i18n.t('k7c3f1c5a')}</span>
            <div className="cv-style-opts">
              {NOTE_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`cv-swatch${note.color === c ? ' on' : ''}`}
                  style={{ background: c }}
                  title={c}
                  onClick={() => onChangeNote(note.id, { color: c })}
                />
              ))}
              <input
                type="color"
                className="cv-color-input"
                value={note.color}
                title={i18n.t('k7c3f1c61')}
                onChange={(e) => onChangeNote(note.id, { color: e.target.value })}
              />
            </div>
          </div>
          <div className="cv-style-sec">
            <span className="cv-style-label">{i18n.t('k7c3f1c5b')}</span>
            <div className="cv-style-opts">
              {NOTE_TEXT_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`cv-swatch${note.textColor === c ? ' on' : ''}`}
                  style={{ background: c }}
                  title={c}
                  onClick={() => onChangeNote(note.id, { textColor: c })}
                />
              ))}
              <input
                type="color"
                className="cv-color-input"
                value={note.textColor}
                title={i18n.t('k7c3f1c61')}
                onChange={(e) => onChangeNote(note.id, { textColor: e.target.value })}
              />
            </div>
          </div>
          <div className="cv-style-sec">
            <span className="cv-style-label">{i18n.t('k7c3f1c5c')}</span>
            <div className="cv-style-opts">
              {NOTE_FONT_SIZES.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`cv-opt${note.fontSize === s ? ' on' : ''}`}
                  onClick={() => onChangeNote(note.id, { fontSize: s })}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
          <div className="cv-style-sec">
            <span className="cv-style-label">{i18n.t('k7c3f1c5d')}</span>
            <div className="cv-style-opts">
              {NOTE_SHAPES.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`cv-opt${note.noteShape === s ? ' on' : ''}`}
                  onClick={() => onChangeNote(note.id, { noteShape: s })}
                >
                  {i18n.t(s === 'rect' ? 'k7c3f1c5e' : s === 'rounded' ? 'k7c3f1c5f' : 'k7c3f1c60')}
                </button>
              ))}
            </div>
          </div>
        </>
      )}
      {shape && (
        <>
          <div className="cv-style-sec">
            <span className="cv-style-label">{i18n.t('k7c3f1c08')}</span>
            <div className="cv-shape-kinds">
              {SHAPE_KINDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`cv-shape-pick${shape.shape === k ? ' on' : ''}`}
                  title={i18n.t(SHAPE_LABEL_KEYS[k])}
                  onClick={() => onChangeShape(shape.id, { shape: k })}
                >
                  <svg viewBox="0 0 100 100">
                    <ShapeGlyph kind={k} />
                  </svg>
                </button>
              ))}
            </div>
          </div>
          <div className="cv-style-sec">
            <span className="cv-style-label">{i18n.t('k7c3f1c62')}</span>
            <div className="cv-style-opts">
              {SHAPE_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`cv-swatch${shape.color === c ? ' on' : ''}`}
                  style={{ background: c }}
                  title={c}
                  onClick={() => onChangeShape(shape.id, { color: c })}
                />
              ))}
              <input
                type="color"
                className="cv-color-input"
                value={shape.color}
                title={i18n.t('k7c3f1c61')}
                onChange={(e) => onChangeShape(shape.id, { color: e.target.value })}
              />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
