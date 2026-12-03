/**
 * 调色台的保存栏：覆盖原图 / 另存副本 + 目录选择 + 保存按钮。
 * 调色参数与保存动作都在 Lightbox 里（要复用同一把保存锁），这里只是那块 UI。
 */
import { pickFolder, isDesktop } from '../../api';
import i18n from '../../i18n';

export default function ColorRoomBar({
  saveMode,
  targetDir,
  addToLibrary,
  saving,
  canSave,
  onSaveMode,
  onTargetDir,
  onAddToLibrary,
  onReset,
  onSave,
}: {
  saveMode: 'overwrite' | 'copy';
  targetDir: string;
  addToLibrary: boolean;
  saving: boolean;
  canSave: boolean;
  onSaveMode: (mode: 'overwrite' | 'copy') => void;
  onTargetDir: (dir: string) => void;
  onAddToLibrary: (v: boolean) => void;
  onReset: () => void;
  onSave: () => void;
}) {
  return (
    <>
      <div className="cr-save-mode">
        <label className="lb-radio">
          <input
            type="radio"
            name="cr-save-mode"
            checked={saveMode === 'overwrite'}
            onChange={() => onSaveMode('overwrite')}
          />
          <span>覆盖原图</span>
        </label>
        <label className="lb-radio">
          <input
            type="radio"
            name="cr-save-mode"
            checked={saveMode === 'copy'}
            onChange={() => onSaveMode('copy')}
          />
          <span>另存为副本</span>
        </label>
      </div>
      {saveMode === 'copy' && (
        <div className="lb-save-dir">
          <div className="lb-dir-row">
            <input
              className="input"
              value={targetDir}
              placeholder={i18n.t('k5dc8aaa9')}
              readOnly={isDesktop}
              onChange={(e) => onTargetDir(e.target.value)}
            />
            {isDesktop && (
              <button
                className="btn sm"
                onClick={async () => {
                  const d = await pickFolder();
                  if (d) onTargetDir(d);
                }}
              >
                选择…
              </button>
            )}
          </div>
          <label className="lb-radio">
            <input type="checkbox" checked={addToLibrary} onChange={(e) => onAddToLibrary(e.target.checked)} />
            <span>保存后加入图库</span>
          </label>
        </div>
      )}
      <div className="lb-edit-actions">
        <button className="btn sm ghost" onClick={onReset}>
          重置
        </button>
        <button className="btn sm primary" disabled={saving || !canSave} onClick={onSave}>
          {saving ? i18n.t('k9b5d32d1') : saveMode === 'copy' ? i18n.t('k476e5b62') : i18n.t('k8a562d6a')}
        </button>
      </div>
    </>
  );
}
