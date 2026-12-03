/**
 * 灯箱里的画质增强弹窗：选模型（自动档 / 超分 / 细节修复 / 线上）与目标画质。
 * 目标画质列表和「已到 8K 也能用细节修复」的判定仍由 Lightbox 计算，这里只负责渲染。
 */
import type { EnhanceStandard, ImageItem } from '../../types';
import i18n from '../../i18n';
import { IconClose, IconWand } from '../Icons';

export type LbModel = { id: string; label: string; desc?: string; available?: boolean; tier?: 'core' | 'extra' };
export type LbRemoteModel = { id: string; name: string };
export type LbModelList = {
  builtin: LbModel[];
  ai: LbModel[];
  repair: LbModel[];
  remote: LbRemoteModel[];
};

export default function EnhanceDialog({
  open,
  item,
  standards,
  target,
  onTarget,
  modelPick,
  onModelPick,
  models,
  pickDesc,
  isRepair,
  onClose,
  onConfirm,
}: {
  open: boolean;
  item: ImageItem;
  standards: EnhanceStandard[];
  target: string;
  onTarget: (v: string) => void;
  modelPick: string;
  onModelPick: (v: string) => void;
  models: LbModelList;
  /** 当前选中模型的说明（没有就不显示） */
  pickDesc: string;
  /** 细节修复：不改变分辨率，因此不要求选目标画质 */
  isRepair: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  if (!open) return null;
  const aiOptions = models.ai.filter((m) => m.available !== false || m.id === modelPick);
  const aiCore = aiOptions.filter((m) => m.tier !== 'extra');
  const aiExtra = aiOptions.filter((m) => m.tier === 'extra');
  const repairOptions = models.repair.filter((m) => m.available !== false || m.id === modelPick);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <b><IconWand /> {i18n.t('k650731de')}</b>
          <button className="btn ghost sm" onClick={onClose}>
            <IconClose />
          </button>
        </div>
        <div className="modal-body" style={{ display: 'block' }}>
          <div className="hint" style={{ marginBottom: 10 }}>
            {i18n.t('k3089d772', { p0: item.width, p1: item.height })}
          </div>
          <div className="field">
            <label>{i18n.t('k8000f187')}</label>
            <select
              className="select"
              style={{ width: '100%' }}
              value={modelPick}
              onChange={(e) => onModelPick(e.target.value)}
            >
              <optgroup label={i18n.t('ka86133b1')}>
                {models.builtin.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </optgroup>
              {repairOptions.length > 0 && (
                <optgroup label={i18n.t('k857b0ebb')}>
                  {repairOptions.map((m) => (
                    <option key={m.id} value={m.id} disabled={m.available === false}>
                      {m.label}
                      {m.available === false ? i18n.t('k6e8eee75') : ''}
                    </option>
                  ))}
                </optgroup>
              )}
              {aiCore.length > 0 && (
                <optgroup label={i18n.t('k40f0918b')}>
                  {aiCore.map((m) => (
                    <option key={m.id} value={m.id} disabled={m.available === false}>
                      {m.label}
                      {m.available === false ? i18n.t('k6e8eee75') : ''}
                    </option>
                  ))}
                </optgroup>
              )}
              {aiExtra.length > 0 && (
                <optgroup label={i18n.t('k5a36007d')}>
                  {aiExtra.map((m) => (
                    <option key={m.id} value={m.id} disabled={m.available === false}>
                      {m.label}
                      {m.available === false ? i18n.t('k6e8eee75') : ''}
                    </option>
                  ))}
                </optgroup>
              )}
              {models.remote.length > 0 && (
                <optgroup label={i18n.t('k9ec2b4af')}>
                  {models.remote.map((r) => (
                    <option key={r.id} value={`remote:${r.id}`}>
                      {r.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            {pickDesc && (
              <div className="hint" style={{ marginTop: 4 }}>
                {pickDesc}
              </div>
            )}
          </div>
          {!isRepair && standards.length > 0 && (
            <div className="field">
              <label>{i18n.t('kac78e34e')}</label>
              <select
                className="select"
                style={{ width: '100%' }}
                value={target}
                onChange={(e) => onTarget(e.target.value)}
              >
                {standards.map((s) => (
                  <option key={s.key} value={s.key}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="hint" style={{ marginTop: 8 }}>
            {isRepair ? i18n.t('k34de09f7') : i18n.t('kc0aa8acf')}
          </div>
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={onClose}>
            {i18n.t('k7c3f1a5c')}
          </button>
          <button className="btn primary" disabled={!isRepair && !target} onClick={onConfirm}>
            {i18n.t('k4d7006d8')}
          </button>
        </div>
      </div>
    </div>
  );
}
