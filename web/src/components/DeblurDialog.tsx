/**
 * 锐化 / 去模糊：独立入口的弹窗（灯箱、列表卡片、顶栏右上角都能打开）。
 *
 * 为什么单独做入口而不是塞进「画质增强」的模型下拉：这两件事的心智不一样。
 * 增强是「把图变大」，去模糊是「不改尺寸、把糊的边缘找回来」，用户看到糊图时
 * 不该先想到「放大」。默认给「自动 · 最佳效果」：有 AI 权重就用 AI（翻转 TTA），
 * 没有就用高质量反卷积（盲选 PSF + 高迭代），不会出现「一闪而过但没变化」。
 */
import { useEffect, useState } from 'react';
import type { EnhanceAiModel, ImageItem } from '../types';
import { api } from '../api';
import { IconClose, IconHighlight } from './Icons';
import i18n from '../i18n';

interface Props {
  open: boolean;
  items: ImageItem[];
  onClose: () => void;
  /** 交给外层跑（单张走逐张增强，多张走批量），返回后本弹窗关闭 */
  onRun: (model: string) => Promise<void>;
}

export default function DeblurDialog({ open, items, onClose, onRun }: Props) {
  const [model, setModel] = useState('deblur-detail');
  const [models, setModels] = useState<EnhanceAiModel[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 八种算法全平铺会让人挑不动：默认只给三档最常用的，其余折起来 */
  const [showMore, setShowMore] = useState(false);

  // 每次打开都重新取一次：用户可能刚在下载中心装完 NAFNet，缓存住会让选项一直灰着
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    api
      .enhanceModels()
      .then((m) => {
        if (!alive) return;
        const list = m.repair || [];
        setModels(list);
        // 默认选自动档（AI 优先、本地兜底）；它不可用时再退回第一个可用项
        const usable = list.find((x) => x.id === 'deblur:auto') || list.find((x) => x.available !== false);
        if (usable) setModel(usable.id);
      })
      .catch(() => setModels([]))
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open]);

  if (!open) return null;

  const picked = models.find((m) => m.id === model);
  const canRun = !busy && !!picked && picked.available !== false;
  // 推荐：自动档 + 通用反卷积 + 多尺度锐化 + 已下载的 AI 去模糊；TV / USM / 未下载的 AI 收进「更多」
  const isRecommended = (m: EnhanceAiModel) =>
    m.id === 'deblur:auto' ||
    m.id === 'deblur-detail' ||
    m.id === 'sharpen-multiscale' ||
    (m.id.startsWith('deblur:') && m.available !== false);
  const shownModels = showMore ? models : models.filter(isRecommended);
  const hiddenCount = models.length - shownModels.length;

  const run = async () => {
    if (!canRun) return;
    setBusy(true);
    try {
      await onRun(model);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => (busy ? undefined : onClose())}>
      <div className="modal-card" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <b>
            <IconHighlight /> {i18n.t('ka652cfaf')}
          </b>
          <button className="btn ghost sm" onClick={onClose} disabled={busy}>
            <IconClose />
          </button>
        </div>
        <div className="modal-body" style={{ display: 'block' }}>
          <div className="hint" style={{ marginBottom: 12 }}>
            {i18n.t('k63ad09da', { p0: items.length })}
          </div>
          {loading && <div className="hint">{i18n.t('kce8ca4c5')}</div>}
          {!loading && !models.length && (
            <div className="hint" style={{ color: 'var(--danger, #d33)' }}>
              {i18n.t('k3f39849f')}
            </div>
          )}
          {shownModels.map((m) => {
            const usable = m.available !== false;
            return (
              <label
                key={m.id}
                style={{
                  display: 'flex',
                  gap: 10,
                  alignItems: 'flex-start',
                  marginBottom: 12,
                  opacity: usable ? 1 : 0.55,
                  cursor: usable ? 'pointer' : 'not-allowed',
                }}
              >
                <input
                  type="radio"
                  name="tuku-deblur-model"
                  checked={model === m.id}
                  disabled={!usable || busy}
                  onChange={() => setModel(m.id)}
                  style={{ marginTop: 3 }}
                />
                <span>
                  <b style={{ display: 'block', fontSize: 13 }}>{m.label}</b>
                  <span className="hint">
                    {m.desc}
                    {usable ? '' : ` · ${m.unavailableReason || i18n.t('k6e8eee75')}`}
                  </span>
                </span>
              </label>
            );
          })}
          {hiddenCount > 0 && (
            <button className="btn sm ghost" style={{ marginTop: 2 }} onClick={() => setShowMore(true)}>
              {i18n.t('kc7043f10')}（{hiddenCount}）
            </button>
          )}
          {showMore && hiddenCount === 0 && (
            <button className="btn sm ghost" style={{ marginTop: 2 }} onClick={() => setShowMore(false)}>
              {i18n.t('kdef9e98b')}
            </button>
          )}
          <div className="hint" style={{ marginTop: 4 }}>
            {i18n.t('k34de09f7')}
          </div>
          <div className="hint" style={{ marginTop: 4 }}>
            {i18n.t('k296c15a8')}
          </div>
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={onClose} disabled={busy}>
            {i18n.t('k7c3f1a5c')}
          </button>
          <button className="btn primary" disabled={!canRun} onClick={() => void run()}>
            {busy ? i18n.t('kcf978c02') : i18n.t('ka18f884e')}
          </button>
        </div>
      </div>
    </div>
  );
}
