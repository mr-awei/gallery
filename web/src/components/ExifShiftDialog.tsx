/**
 * 批量修正 EXIF 拍摄时间（时区错乱）：
 * 相机时区设错时（相机停在 UTC、出国忘了调），把一批照片的 EXIF 时间统一平移 N 小时，
 * 可选同时把文件时间（Finder / 资源管理器）改成新的拍摄时间。
 * 服务端原地改 EXIF 字节，不重编码、不损画质；只支持 JPEG。
 */
import { useState } from 'react';
import { api } from '../api';
import { useEscClose } from '../lib/useEscClose';
import { IconClose } from './Icons';
import i18n from '../i18n';

interface Props {
  ids: number[];
  onClose: () => void;
  onToast: (msg: string, kind?: 'info' | 'error') => void;
  onDone: () => void;
}

const PRESETS = [-12, -8, -5, -1, 1, 5, 8, 12];

export default function ExifShiftDialog({ ids, onClose, onToast, onDone }: Props) {
  const [hours, setHours] = useState('8');
  const [offset, setOffset] = useState('');
  const [syncFileTime, setSyncFileTime] = useState(true);
  const [busy, setBusy] = useState(false);

  useEscClose(busy ? () => {} : onClose);

  const deltaMinutes = Math.round(Number(hours) * 60);
  const offsetValid = !offset.trim() || /^[+-](0\d|1[0-4]):[0-5]\d$/.test(offset.trim());
  const valid = Number.isFinite(deltaMinutes) && offsetValid && (deltaMinutes !== 0 || !!offset.trim());

  const submit = async () => {
    if (busy || !valid) return;
    setBusy(true);
    try {
      const r = await api.exifTimeShift(ids, deltaMinutes, { offset: offset.trim(), syncFileTime });
      const parts = [i18n.t('kExifShiftDone', { p0: r.shifted })];
      if (r.skipped) parts.push(i18n.t('kExifShiftSkipped', { p0: r.skipped }));
      if (r.failed.length) parts.push(i18n.t('kExifShiftFailed', { p0: r.failed.length, p1: r.failed[0].error }));
      onToast(parts.join(' · '), r.failed.length ? 'error' : 'info');
      onDone();
      onClose();
    } catch (e) {
      onToast((e as Error)?.message || i18n.t('k24182b23'), 'error');
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={busy ? undefined : onClose}>
      <div className="modal-card" style={{ maxWidth: 480 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <b>
            {i18n.t('kExifShiftTitle')} · {ids.length} {i18n.t('kExifShiftUnit')}
          </b>
          <button className="btn ghost sm" onClick={onClose} disabled={busy} aria-label={i18n.t('kb15d9127')}>
            <IconClose />
          </button>
        </div>
        <div className="modal-body" style={{ display: 'block' }}>
          <div className="field">
            <label>{i18n.t('kExifShiftHours')}</label>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                className="input"
                type="number"
                step="0.5"
                style={{ width: 110 }}
                value={hours}
                onChange={(e) => setHours(e.target.value)}
              />
              <span>{i18n.t('kExifShiftHoursSuffix')}</span>
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
              {PRESETS.map((h) => (
                <button key={h} type="button" className="btn sm" onClick={() => setHours(String(h))}>
                  {h > 0 ? `+${h}` : h}
                </button>
              ))}
            </div>
            <div className="hint" style={{ marginTop: 6 }}>{i18n.t('kExifShiftHint')}</div>
          </div>
          <div className="field" style={{ marginTop: 12 }}>
            <label>{i18n.t('kExifShiftOffset')}</label>
            <input
              className="input"
              style={{ maxWidth: 160 }}
              value={offset}
              placeholder="+08:00"
              onChange={(e) => setOffset(e.target.value)}
            />
            <div className="hint" style={{ marginTop: 6 }}>{i18n.t('kExifShiftOffsetHint')}</div>
          </div>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 }}>
            <input type="checkbox" checked={syncFileTime} onChange={(e) => setSyncFileTime(e.target.checked)} />
            {i18n.t('kExifShiftSync')}
          </label>
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={onClose} disabled={busy}>
            {i18n.t('kb15d9127')}
          </button>
          <button className="btn primary" onClick={submit} disabled={busy || !valid}>
            {busy ? i18n.t('kExifShiftBusy') : i18n.t('kExifShiftApply')}
          </button>
        </div>
      </div>
    </div>
  );
}