import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, formatSize, pickFolder, revealFile } from '../api';
import type { ConvertFormat, ConvertJobStatus, ConvertPreflight } from '../api/convert';
import { IconClose } from './Icons';
import i18n from '../i18n';

/**
 * 格式转换对话框。
 *
 * 三条硬规则（都是用户踩过的坑）：
 * 1. 不静默降级：目标格式会丢透明 / 降位深 / 只取第一帧 / 有损时，先展示变化清单，勾选确认后才执行。
 * 2. 不静默失败：逐张列出失败原因；ImageMagick 缺失时直接说明修复方式，而不是点完没反应。
 * 3. 覆盖可找回：覆盖前服务端会备份原文件，结果里把备份路径给出来。
 */
interface Props {
  /** 要转换的图片 id（单张与批量共用） */
  ids: number[];
  onClose: () => void;
  onToast?: (msg: string, kind?: 'info' | 'error') => void;
  /** 转换结束（父级据此刷新列表/缩略图） */
  onDone?: () => void;
  /** 覆盖模式后需要就地替换当前灯箱里的这张图 */
  onReplaced?: () => void;
}

type Phase = 'pick' | 'confirm' | 'run' | 'done';

const GROUPS: { key: ConvertFormat['group']; title: string }[] = [
  { key: 'lossless', title: i18n.t('kbfc2cee5') },
  { key: 'near', title: i18n.t('kd25adce7') },
  { key: 'limited', title: i18n.t('k86de7a7b') },
];

const TAG: Record<ConvertFormat['group'], { text: string; cls: string }> = {
  lossless: { text: i18n.t('k82c02eaa'), cls: 'lossless' },
  near: { text: i18n.t('kdf2c1a40'), cls: 'near' },
  limited: { text: i18n.t('k895558d9'), cls: 'limited' },
  lossy: { text: i18n.t('kb1baf14a'), cls: 'lossy' },
};

export default function FormatConvertDialog({ ids, onClose, onToast, onDone, onReplaced }: Props) {
  const [formats, setFormats] = useState<ConvertFormat[] | null>(null);
  const [magick, setMagick] = useState<{ available: boolean; version: string; error: string; quantum: number; hdri: boolean } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [to, setTo] = useState('png');
  const [mode, setMode] = useState<'copy' | 'overwrite'>('copy');
  /** 副本保存位置：空 = 与原图同目录（老行为），非空 = 用户自选的目录 */
  const [outDir, setOutDir] = useState('');
  const [noCompression, setNoCompression] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [phase, setPhase] = useState<Phase>('pick');
  const [preflight, setPreflight] = useState<ConvertPreflight | null>(null);
  const [ack, setAck] = useState(false);
  const [job, setJob] = useState<ConvertJobStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback((refresh = false) => {
    setLoadError('');
    api
      .convertFormats(refresh)
      .then((r) => {
        setFormats(r.formats);
        setMagick(r.magick);
      })
      .catch((err) => setLoadError((err as Error).message));
  }, []);
  useEffect(() => {
    load(false);
  }, [load]);

  const target = useMemo(() => formats?.find((f) => f.key === to) || null, [formats, to]);

  // 任务进度：转换期间 600ms 轮询一次（与灯箱/图库的 SSE 快照互不依赖，关掉弹窗任务照常跑完）
  useEffect(() => {
    if (phase !== 'run') return;
    let stop = false;
    const tick = async () => {
      try {
        const s = await api.convertStatus();
        if (stop) return;
        setJob(s);
        if (!s.running) {
          setPhase('done');
          onDone?.();
          if (s.failed > 0 && s.done === 0) onToast?.(i18n.t('k3b189f2e', { p0: s.failed }), 'error');
        }
      } catch {
        /* 一次轮询失败不打断任务，下一轮继续 */
      }
    };
    const timer = setInterval(tick, 600);
    void tick();
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [phase, onDone, onToast]);

  const runPreflight = async () => {
    setBusy(true);
    setError('');
    setAck(false);
    try {
      const pf = await api.convertPreflight(ids, to);
      setPreflight(pf);
      setPhase('confirm');
    } catch (err) {
      setError(i18n.t('k49b3686d', { p0: (err as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await api.convertStart({
        ids,
        to,
        mode,
        // 只有副本模式才带位置；覆盖是写回原文件
        outDir: mode === 'copy' ? outDir || undefined : undefined,
        noCompression,
        acknowledged: true,
      });
      setJob(r.job);
      setPhase('run');
      if (mode === 'overwrite') onReplaced?.();
    } catch (err) {
      setError(i18n.t('k3465b483', { p0: (err as Error).message }));
      setPhase('pick');
    } finally {
      setBusy(false);
    }
  };

  const cancelJob = () => {
    void api.convertCancel().catch(() => {});
  };

  const pickOutDir = async () => {
    const p = await pickFolder().catch(() => null);
    if (p) setOutDir(p);
  };

  /** 只重试上一轮失败项：批量里坏两三张时不用整批重跑 */
  const retryFailed = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await api.convertRetry();
      setJob(r.job);
      setPhase('run');
    } catch (err) {
      setError(i18n.t('k3465b483', { p0: (err as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const warnings = useMemo(() => groupWarnings(preflight?.items || []), [preflight]);
  const convertible = (preflight?.items || []).filter((i) => !i.skip).length;
  const needAck = warnings.length > 0 || mode === 'overwrite';

  const results = job?.results || [];
  const succeeded = results.filter((r) => r.ok && !r.skipped);
  // 计数用服务端累计值：results 只回最近 200 条，几千张时不能用数组长度当总数
  const okCount = job?.done ?? succeeded.length;
  const skipCount = job?.skipped ?? 0;
  const failCount = job?.failed ?? 0;
  const failures = job?.failures || results.filter((r) => !r.ok);
  const bytesBefore = succeeded.reduce((s, r) => s + (r.bytesBefore || 0), 0);
  const bytesAfter = succeeded.reduce((s, r) => s + (r.bytesAfter || 0), 0);
  const backups = succeeded.filter((r) => r.backup);
  const firstOut = succeeded.find((r) => r.path);

  const popular = (formats || []).filter((f) => f.popular);
  const others = (formats || []).filter((f) => !f.popular);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.stopPropagation()} onClick={phase === 'run' ? undefined : onClose}>
      <div className="modal-card exp-card conv-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <b>{i18n.t('k238b590a')}</b>
          <button className="icon-btn" onClick={onClose} title={i18n.t('kb15d9127')}>
            <IconClose />
          </button>
        </div>

        <div className="modal-body conv-body">
          {loadError && <div className="conv-alert error">{loadError}</div>}

          {magick && !magick.available && (
            <div className="conv-alert error">
              <b>{i18n.t('kea4f1796')}</b>
              <p>{i18n.t('kb35ff7b1')}</p>
              <button className="conv-btn" onClick={() => load(true)}>
                {i18n.t('kf515f8fb')}
              </button>
            </div>
          )}

          {error && <div className="conv-alert error">{error}</div>}

          {/* ------------------------------ 选择格式 ------------------------------ */}
          {phase === 'pick' && magick?.available && (
            <>
              <div className="conv-lead">
                <span>{i18n.t('k18bacbf3')}</span>
                <span className="conv-count">{i18n.t('k725e1cf3', { p0: ids.length })}</span>
              </div>

              {GROUPS.map((g) => {
                const list = popular.filter((f) => f.group === g.key);
                if (!list.length) return null;
                return (
                  <div className="conv-group" key={g.key}>
                    <div className="conv-group-title">{g.title}</div>
                    <div className="exp-chips">
                      {list.map((f) => (
                        <FormatChip key={f.key} f={f} on={to === f.key} onClick={() => setTo(f.key)} />
                      ))}
                    </div>
                  </div>
                );
              })}

              {others.length > 0 && (
                <div className="conv-group">
                  <button className="conv-more" onClick={() => setShowAll((v) => !v)}>
                    {showAll ? i18n.t('k06fb13a0') : i18n.t('k2b934ad4', { p0: others.length })}
                  </button>
                  {showAll && (
                    <div className="conv-all">
                      {GROUPS.map((g) => {
                        const list = others.filter((f) => f.group === g.key);
                        if (!list.length) return null;
                        return (
                          <div key={g.key}>
                            <div className="conv-group-title">{g.title}</div>
                            <div className="exp-chips">
                              {list.map((f) => (
                                <FormatChip key={f.key} f={f} on={to === f.key} onClick={() => setTo(f.key)} />
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {target && (
                <div className="conv-note">
                  <b>{target.label}</b>
                  <span>{target.note}</span>
                  <span className="conv-caps">
                    {target.alpha && <em>{i18n.t('k1144fe3a')}</em>}
                    <em>{i18n.t('kecdcd570', { p0: target.maxDepth })}</em>
                  </span>
                </div>
              )}

              {magick && !magick.hdri && (to === 'exr' || to === 'hdr') && (
                <div className="conv-alert error">{i18n.t('k2726b6e2')}</div>
              )}

              <label className="conv-check">
                <input type="checkbox" checked={noCompression} onChange={(e) => setNoCompression(e.target.checked)} />
                <span>{i18n.t('k107bb2b0')}</span>
              </label>

              <div className="exp-field">
                <label>{i18n.t('k9b15e2d9')}</label>
                <div className="exp-chips">
                  <button className={`exp-chip${mode === 'copy' ? ' on' : ''}`} onClick={() => setMode('copy')}>
                    {i18n.t('k3ea5fdd6')}
                  </button>
                  <button className={`exp-chip${mode === 'overwrite' ? ' on' : ''}`} onClick={() => setMode('overwrite')}>
                    {i18n.t('k066f1b66')}
                  </button>
                </div>
                <div className={`conv-hint${mode === 'overwrite' ? ' warn' : ''}`}>
                  {mode === 'copy' ? i18n.t('k1e57189d') : i18n.t('k42140226')}
                </div>
              </div>

              {mode === 'copy' && (
                <div className="exp-field">
                  <label>{i18n.t('k38197cbc')}</label>
                  <div className="conv-outdir">
                    <span className={`conv-outdir-path${outDir ? ' chosen' : ''}`} title={outDir || i18n.t('k818b2397')}>
                      {outDir || i18n.t('k818b2397')}
                    </span>
                    <button className="conv-btn" onClick={() => void pickOutDir()}>
                      {i18n.t('ka0249eda')}
                    </button>
                    {outDir && (
                      <button className="conv-btn" onClick={() => setOutDir('')}>
                        {i18n.t('k7468f3e5')}
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className="conv-actions">
                <button className="conv-btn" onClick={onClose}>
                  {i18n.t('kb15d9127')}
                </button>
                <button className="conv-btn primary" disabled={busy || !target} onClick={() => void runPreflight()}>
                  {busy ? i18n.t('k57009794') : i18n.t('kfcb5bc73')}
                </button>
              </div>
            </>
          )}

          {/* ------------------------------ 确认变化 ------------------------------ */}
          {phase === 'confirm' && preflight && (
            <>
              <div className="conv-lead">
                <span>
                  {preflight.target.label} · {i18n.t('k725e1cf3', { p0: convertible })}
                </span>
                {preflight.sameItems > 0 && (
                  <span className="conv-count">{i18n.t('ke3abf839', { p0: preflight.sameItems })}</span>
                )}
              </div>

              {warnings.length > 0 && (
                <div className="conv-panel warn">
                  <div className="conv-panel-title">{i18n.t('k62c78014')}</div>
                  <ul>
                    {warnings.map((w) => (
                      <li key={w.key}>
                        <b>{w.count} ×</b> {w.message}
                        {w.titles.length > 0 && <em>（{w.titles.slice(0, 3).join('、')}{w.count > 3 ? '…' : ''}）</em>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {mode === 'overwrite' && (
                <div className="conv-panel warn">
                  <div className="conv-panel-title">{i18n.t('k415ddfbe', { p0: convertible })}</div>
                  <p>{i18n.t('kbae4b6d2')}</p>
                </div>
              )}

              {mode === 'copy' && (
                <div className="conv-panel">
                  <div className="conv-panel-title">
                    {i18n.t('kec7d0808', { p0: outDir || i18n.t('kc6fa5565') })}
                  </div>
                </div>
              )}

              {preflight.blocked.length > 0 && (
                <div className="conv-panel">
                  <div className="conv-panel-title">{i18n.t('k71916288')}</div>
                  <ul>
                    {preflight.blocked.slice(0, 8).map((b) => (
                      <li key={b.id}>
                        {b.title || `#${b.id}`} — {i18n.t('k0f6c9013', { p0: b.reason })}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {needAck && (
                <label className="conv-check">
                  <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
                  <span>{i18n.t('k36db2791')}</span>
                </label>
              )}

              <div className="conv-actions">
                <button className="conv-btn" onClick={() => setPhase('pick')} disabled={busy}>
                  {i18n.t('k06fb13a0')}
                </button>
                <button
                  className="conv-btn primary"
                  disabled={busy || (needAck && !ack) || convertible === 0}
                  onClick={() => void start()}
                >
                  {i18n.t('ka963a10a')}
                </button>
              </div>
            </>
          )}

          {/* -------------------------------- 进行中 -------------------------------- */}
          {phase === 'run' && (
            <>
              <div className="conv-lead">
                <span>{i18n.t('kdae96288', { p0: (job?.done || 0) + (job?.failed || 0) + (job?.skipped || 0), p1: job?.total || ids.length })}</span>
                <span className="conv-count">{job?.currentTitle || ''}</span>
              </div>
              <div className="conv-bar">
                <i
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round((((job?.done || 0) + (job?.failed || 0) + (job?.skipped || 0)) / Math.max(1, job?.total || ids.length)) * 100)
                    )}%`,
                  }}
                />
              </div>
              <div className="conv-stats">
                <span>{i18n.t('ke44d9f30', { p0: job?.done || 0 })}</span>
                <span>{i18n.t('k3f65714c', { p0: job?.skipped || 0 })}</span>
                <span className={job?.failed ? 'bad' : ''}>{i18n.t('k3b189f2e', { p0: job?.failed || 0 })}</span>
              </div>
              <div className="conv-actions">
                <button className="conv-btn" onClick={cancelJob}>
                  {i18n.t('kd926e2f5')}
                </button>
              </div>
            </>
          )}

          {/* --------------------------------- 结果 --------------------------------- */}
          {phase === 'done' && job && (
            <>
              <div className="conv-lead">
                <b>{job.cancelled ? i18n.t('k1492a7f7') : i18n.t('k6bfe1658')}</b>
                <span className="conv-count">
                  {job.mode === 'overwrite' ? i18n.t('k066f1b66') : i18n.t('k3ea5fdd6')} · {String(job.to).toUpperCase()}
                </span>
              </div>

              <div className="conv-stats">
                <span>{i18n.t('ke44d9f30', { p0: okCount })}</span>
                <span>{i18n.t('k3f65714c', { p0: skipCount })}</span>
                <span className={failCount ? 'bad' : ''}>{i18n.t('k3b189f2e', { p0: failCount })}</span>
                {bytesBefore > 0 && (
                  <span>
                    {formatSize(bytesBefore)} → {formatSize(bytesAfter)}
                  </span>
                )}
              </div>

              {backups.length > 0 && (
                <div className="conv-panel">
                  <div className="conv-panel-title">{i18n.t('k1ac38870', { p0: backups[0].backup })}</div>
                  {backups.length > 1 && <p>共 {backups.length} 个备份文件</p>}
                </div>
              )}

              {failures.length > 0 && (
                <div className="conv-panel error">
                  <div className="conv-panel-title">{i18n.t('k6060a344')}</div>
                  <ul>
                    {failures.slice(0, 12).map((r) => (
                      <li key={r.id}>
                        #{r.id} — {r.error || r.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="conv-actions">
                {failCount > 0 && (job.failedIds?.length || 0) > 0 && (
                  <button className="conv-btn" disabled={busy} onClick={() => void retryFailed()}>
                    {i18n.t('kff1b9866')}
                  </button>
                )}
                {firstOut?.path && (
                  <button
                    className="conv-btn"
                    onClick={() => revealFile(firstOut.path!).catch((e: Error) => onToast?.(e.message, 'error'))}
                  >
                    {i18n.t('k69c50ffd')}
                  </button>
                )}
                <button className="conv-btn primary" onClick={onClose}>
                  {i18n.t('kb15d9127')}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

function FormatChip({ f, on, onClick }: { f: ConvertFormat; on: boolean; onClick: () => void }) {
  const tag = TAG[f.group];
  return (
    <button className={`exp-chip conv-fmt${on ? ' on' : ''}`} onClick={onClick} title={f.note}>
      {f.label}
      <span className={`conv-tag ${tag.cls}`}>{tag.text}</span>
    </button>
  );
}

function groupWarnings(items: ConvertPreflight['items']) {
  const map = new Map<string, { key: string; message: string; count: number; titles: string[] }>();
  for (const it of items) {
    for (const w of it.warnings || []) {
      const key = `${w.code}:${w.limitation || ''}`;
      const hit = map.get(key);
      if (hit) {
        hit.count++;
        if (it.title && hit.titles.length < 3) hit.titles.push(it.title);
      } else {
        map.set(key, { key, message: w.message, count: 1, titles: it.title ? [it.title] : [] });
      }
    }
  }
  return [...map.values()];
}
