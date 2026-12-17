/**
 * 只读挂载（外接硬盘 / SD 卡）：可以挂进图库浏览、选片、打分，
 * 但不删、不移动、不覆盖原图；唯一写入是选片结果 XMP sidecar（Lightroom / C1 直接认）。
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
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .settings()
      .then((s) => setDirs(Array.isArray(s.readonlyDirs) ? s.readonlyDirs : []))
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

  const add = async () => {
    const dir = await pickFolder();
    if (!dir || dirs.includes(dir)) return;
    await save([...dirs, dir]);
    // 新挂载的卡先扫一遍，把里面的素材登记进库
    api.importLocal().catch(() => {});
  };

  return (
    <Card title={i18n.t('kRoTitle')} desc={i18n.t('kRoDesc')}>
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