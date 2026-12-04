/**
 * 灯箱里的裁切面板：比例 / 尺寸 / 焦点 + 保存方式。
 * 与本地的批量裁切台共用 CropSettings 与 SaveModeBlock，这里只把两者拼成灯箱侧栏。
 */
import CropSettings, { type CropControlState } from '../CropSettings';
import SaveModeBlock, { type SaveModeState } from '../SaveModeBlock';
import i18n from '../../i18n';
import { IconClose } from '../Icons';

export default function CropPanel({
  crop,
  cropOut,
  cropPixels,
  ndOn,
  saveMode,
  targetDir,
  addToLibrary,
  busy,
  saving,
  onCropChange,
  onCenter,
  onFocus,
  onSaveModeChange,
  onReset,
  onSave,
  onClose,
}: {
  crop: CropControlState;
  /** 「不进行调整」时为空，此时按选框在原图上的实际像素输出 */
  cropOut: { w: number; h: number } | null;
  cropPixels: { w: number; h: number };
  ndOn: boolean;
  saveMode: SaveModeState['saveMode'];
  targetDir: string;
  addToLibrary: boolean;
  busy: boolean;
  saving: boolean;
  onCropChange: (p: Partial<CropControlState>) => void;
  onCenter: () => void;
  onFocus: () => void;
  onSaveModeChange: (p: Partial<SaveModeState>) => void;
  onReset: () => void;
  onSave: () => void;
  onClose: () => void;
}) {
  return (
    <div className="lb-edit-panel" onClick={(e) => e.stopPropagation()}>
      <div className="lb-edit-head">
        <b>裁切</b>
        <button
          className="btn sm ghost"
          onClick={onClose}
          title={i18n.t('k4ede3d3e')}
          aria-label={i18n.t('k4ede3d3e')}
        >
          <IconClose size={14} />
        </button>
      </div>

      <CropSettings
        value={crop}
        allowFree
        onChange={onCropChange}
        busy={busy}
        outputHint={
          cropOut ? i18n.t('k9169a065', { p0: cropOut.w, p1: cropOut.h }) : i18n.t('kc7fddbb3', { p0: cropPixels.w, p1: cropPixels.h })
        }
        onCenter={onCenter}
        onFocus={onFocus}
        centerLabel={i18n.t('k942414c4')}
        focusLabel={i18n.t('k5df941c3')}
      />
      <div className="lb-edit-hint">拖动选框内部平移，拖四边/四角调整大小</div>

      {/* 保存方式：与批量裁切台同一个组件（覆盖原图 / 另存副本到自定目录） */}
      <SaveModeBlock
        value={{ saveMode, targetDir, addToLibrary }}
        count={1}
        overwriteHint={ndOn ? i18n.t('kdd63949f') : i18n.t('k68ff08a7')}
        onChange={onSaveModeChange}
      />

      <div className="lb-edit-actions">
        <button className="btn sm ghost" onClick={onReset}>
          重置
        </button>
        <button className="btn sm primary" disabled={saving} onClick={onSave}>
          {saving ? i18n.t('k9b5d32d1') : saveMode === 'copy' ? i18n.t('kdf3bb6a7') : i18n.t('kba2046f3')}
        </button>
      </div>
    </div>
  );
}
