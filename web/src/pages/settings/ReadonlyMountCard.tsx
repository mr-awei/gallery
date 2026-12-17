/**
 * 只读挂载（外接硬盘 / SD 卡）：可以挂进图库浏览、选片、打分，
 * 默认严格只读，连 XMP 也不写；用户显式开启后才允许 sidecar，供 Lightroom / C1 直接读取。
 */
import { useEffect, useState } from 'react';
import { api, pickFolder } from '../../api';
import i18n from '../../i18n';
import Card from './Card';

interface Props {
  onToast: (msg: string, kind?: 'info' | 'error') => void;
}

export default function ReadonlyMountCard({ onToast }: Props) {
  const [dirs, setDirs] = useState<string[]>([]);
  const [allowXmp, setAllowXmp] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .settings()
      .then((s) => {
        setDirs(Array.isArray(s.readonlyDirs) ? s.readonlyDirs : []);
        setAllowXmp(s.readonlyXmpSidecar === true);
      })
      .catch(() => {});
  }, []);

  const save = async (next: string[]) => {
    setBusy(true);
    try {
      const saved = await api.saveSettings({ readonlyDirs: next });
      setDirs(Array.isArray(saved.readonlyDirs) ? saved.readonlyDirs : next);
      onToast(i18n.t('kRoMounted'));
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const toggleXmp = async (checked: boolean) => {
    setBusy(true);
    try {
      const saved = await api.saveSettings({ readonlyXmpSidecar: checked });
      setAllowXmp(saved.readonlyXmpSidecar === true);
      onToast(i18n.t('kRoMounted'));
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    const dir = await pickFolder();
    if (!dir || dirs.includes(dir)) return;
    await save([...dirs, dir]);
    // 新挂载的卡先扫一遍，把里面的素材登记进库
    api.importLocal().catch(() => {});
  };

  return (
    <Card title={i18n.t('kRoTitle')} desc={i18n.t('kRoDesc')}>
      <label className="switch-row" style={{ alignItems: 'flex-start', marginBottom: 10 }}>
        <span>
          {i18n.t('kRoXmpAllow')}
          <span className="hint" style={{ display: 'block', marginTop: 4 }}>{i18n.t('kRoXmpHint')}</span>
        </span>
        <input type="checkbox" checked={allowXmp} disabled={busy} onChange={(e) => void toggleXmp(e.target.checked)} />
      </label>
      {dirs.length === 0 && <div className="settings-desc">{i18n.t('kRoEmpty')}</div>}
      <div style={{ display: 'grid', gap: 6 }}>
        {dirs.map((d) => (
          <div key={d} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <code style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d}</code>
            <button className="btn sm" disabled={busy} onClick={() => save(dirs.filter((x) => x !== d))}>
              {i18n.t('kRoRemove')}
            </button>
          </div>
        ))}
      </div>
      <div style={{ marginTop: 10 }}>
        <button className="btn sm" disabled={busy} onClick={add}>
          + {i18n.t('kRoAdd')}
        </button>
      </div>
    </Card>
  );
}