import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, quiet } from '../api';
import { confirmDialog } from '../components/Dialogs';
import { ensureHardware, hardwareFeatureForModel } from '../lib/hardware';
import { subscribeEvents } from '../events';
import type {
  AiUpscaleStatus,
  EnhanceCandidates,
  EnhanceConfig,
  EnhanceJobStatus,
  EnhanceModel,
  EnhanceRemoteService,
  EnhanceStandard,
  ImageItem,
  Settings,
} from '../types';
import { IconRefresh, IconWand } from '../components/Icons';
import { IconWarning } from '../components/Icons';
import i18n from '../i18n';

interface Props {
  onToast: (msg: string, kind?: 'info' | 'error') => void;
  onLibraryChanged: () => void;
}

/** 内容类型 id → 词条 key；与 server/lib/content-type.js 的 CONTENT_KINDS 对齐 */
const KIND_KEYS: Record<string, string> = {
  person: 'keec124ab',
  landscape: 'kfc30335a',
  product: 'ka015434e',
  food: 'kc8922754',
  animal: 'k83d7b8a4',
  architecture: 'k4b7aab3e',
  anime: 'k613849e5',
  document: 'k65aaa03e',
  other: 'k0d98c747',
};

/** 任务耗时用 m:ss：只有整批进度的数字看不出「还在跑还是卡住」 */
function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export default function Enhance({ onToast, onLibraryChanged }: Props) {
  const [standards, setStandards] = useState<EnhanceStandard[]>([]);
  const [config, setConfig] = useState<EnhanceConfig | null>(null);
  const [candidates, setCandidates] = useState<EnhanceCandidates>({ standard: '2k', count: 0, items: [] });
  const [target, setTarget] = useState('2k');
  const targetRef = useRef(target);
  targetRef.current = target;
  const [models, setModels] = useState<{
    builtin: EnhanceModel[];
    remote: EnhanceRemoteService[];
    ai: { id: string; label: string; desc: string; available?: boolean; tier?: 'core' | 'extra' }[];
    repair?: { id: string; label: string; desc: string; available?: boolean; tier?: 'core' | 'extra' }[];
    aiInstalled: boolean;
  }>({ builtin: [], remote: [], ai: [], repair: [], aiInstalled: false });
  const [aiStatus, setAiStatus] = useState<AiUpscaleStatus | null>(null);
  const [model, setModel] = useState('');
  const [processing, setProcessing] = useState<Set<number>>(new Set());
  const [job, setJob] = useState<EnhanceJobStatus | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);

  const isAi = model.startsWith('ai-');

  // 用序号防止「晚到的旧响应」覆盖新列表（增强后列表变化很快，必须只认最新一次请求）
  const candReqRef = useRef(0);
  const loadCandidates = useCallback(async (standard?: string) => {
    const reqId = ++candReqRef.current;
    try {
      const c = await api.enhanceCandidates(standard || targetRef.current);
      if (reqId === candReqRef.current) setCandidates(c);
    } catch {
      /* ignore */
    }
  }, []);

  const loadAll = useCallback(async () => {
    const [std, md, ai, jb] = await Promise.all([
      api.enhanceStandards(),
      api.enhanceModels(),
      api.aiUpscaleStatus().catch(() => null),
      api.enhanceJob().catch(() => null),
    ]);
    setStandards(std.standards);
    setConfig(std.config);
    // 新预设：2K 起步、最高 8K。老设置里低于 2K 的不再当默认值，
    // 但也不悄悄改用户的设置 —— 只有用户真的在页面上换档才写回。
    const configured = std.config?.standard || '';
    const highPresets = new Set([
      '2k', '2k+', '3k', '3k+', '4k', '4k+', '5k', '5k+', '6k', '6k+', '7k', '7k+', '8k', '8k+',
    ]);
    const nextTarget = highPresets.has(configured) ? configured : '2k';
    setTarget(nextTarget);
    targetRef.current = nextTarget;
    setModels(md);
    // 默认优先用 AI 超分模型：内置模型只是插值放大（像素变多但不产生新细节），
    // AI 才会真正合成细节。已装社区模型时优先 4xLSDIR：通用照片最稳，
    // 而老的 NMKD-Siax 是二次元向权重，放大真人会磨皮成插画感
    const aiUsable = md.ai.filter((m: { available?: boolean }) => m.available);
    const preferred =
      aiUsable.find((m: { id: string }) => m.id === 'esrgan:4xLSDIR') ||
      aiUsable.find((m: { tier?: string }) => m.tier !== 'extra') ||
      aiUsable[0];
    setModel(
      (m) => m || (md.aiInstalled ? preferred?.id || md.ai[0]?.id : '') || std.config.model || md.builtin[0]?.id || ''
    );
    if (ai) setAiStatus(ai);
    if (jb) setJob(jb);
    loadCandidates(); // 走带序号防护的同一入口
  }, [loadCandidates]);

  useEffect(() => {
    loadAll().catch(() => onToast(i18n.t('kcc81ccea')));
  }, [loadAll]);

  // 任务进行中 / 运行库下载中 → 订阅 job 事件（原 1s 轮询，现为服务端变化才推送）
  const jobRef = useRef(job);
  jobRef.current = job;
  const aiStatusRef = useRef(aiStatus);
  aiStatusRef.current = aiStatus;

  useEffect(() => {
    let tick = 0;
    const off = subscribeEvents('job', (d) => {
      try {
        if (d?.enhance && jobRef.current?.running) {
          const st = d.enhance;
          setJob(st);
          // 批量处理中：周期性同步一次列表，已完成的图片及时从「待增强」里消失
          tick += 1;
          if (tick % 5 === 0) loadCandidates();
          if (!st.running) {
            onToast(
              i18n.t('kfc569c0c', { p0: st.done, p1: st.skipped ? i18n.t('k342d9d9c', { p0: st.skipped }) : '', p2: st.failed ? i18n.t('kfb601e6f', { p0: st.failed }) : '' })
            );
            loadCandidates();
            onLibraryChanged();
          }
        }
        if (d?.aiUp && aiStatusRef.current?.downloading) {
          const st = d.aiUp;
          setAiStatus(st);
          if (!st.downloading && st.installed) {
            onToast(i18n.t('k556a8470'));
            api.enhanceModels().then(setModels).catch(quiet);
          }
        }
      } catch {
        /* ignore */
      }
    });
    return () => {
      off();
    };
  }, [loadCandidates, onLibraryChanged, onToast]);

  const refresh = useCallback(() => {
    loadCandidates();
    onLibraryChanged();
  }, [loadCandidates, onLibraryChanged]);

  // 已耗时每秒自己走：模型推理阶段可能很久没有进度事件，数字不能停在启动那一刻
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!job?.running) return;
    const timer = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [job?.running]);

  /** 目标画质：只提供到 8K（再高会撞单张内存保护线），高画质由服务端分多轮增强 */
  const changeTarget = (value: string) => {
    if (value === targetRef.current) return;
    targetRef.current = value;
    setTarget(value);
    // 与设置页共用同一个字段：下次打开增强页/自动增强都用同一目标画质
    void api
      .saveSettings({ enhance: { ...(config || {}), standard: value } } as Partial<Settings>)
      .catch((err) => onToast((err as Error).message, 'error'));
    loadCandidates(value);
  };

  /**
   * 目标尺寸装不进原格式时先问用户（如 WebP 选 8K）：转 JPEG 后继续。
   * 转格式是软件该解决的事，但会改扩展名、替换原文件，必须先得到确认。
   */
  const askFormatConvert = async (ids: number[]) => {
    try {
      const pre = await api.enhancePreflight(ids, model, targetRef.current);
      if (pre.blocked?.length) {
        onToast(pre.blocked[0].reason, 'error');
        return { run: false, allowConvert: false };
      }
      if (!pre.convert?.length) return { run: true, allowConvert: false };
      const first = pre.convert[0];
      const msg =
        pre.convert.length === 1
          ? `这张图是 ${first.from.toUpperCase()}，增强后会得到 ${first.outWidth}×${first.outHeight}，` +
            `超过 ${first.from.toUpperCase()} 单边上限，直接保存会失败。\n\n` +
            `是否转成 JPEG 后继续？扩展名会变为 .jpg，原文件将被替换。`
          : `有 ${pre.convert.length} 张图的目标尺寸超过原格式上限，需要转成 JPEG 才能保存。\n\n` +
            `是否继续？这些图的扩展名会变为 .jpg，原文件将被替换。`;
      return { run: await confirmDialog(msg), allowConvert: true };
    } catch {
      // 预检失败不拦：后端会再判一次
      return { run: true, allowConvert: false };
    }
  };

  const doEnhance = async (id: number) => {
    // 模型档（Vulkan 外部程序 / Swin2SR）先过硬件门槛：内插值档不碰模型，不用检查
    if (!(await ensureHardware(hardwareFeatureForModel(model)))) return;
    const pre = await askFormatConvert([id]);
    if (!pre.run) return;
    setProcessing((p) => new Set(p).add(id));
    try {
      const { item, noop } = await api.enhanceImage(id, model, targetRef.current, pre.allowConvert);
      if (noop) {
        // 库记录与磁盘不同步时会出现「列表里有、实际已达标」：底层什么都没做，
        // 不能报「已增强至 W×H」，重新拉一次列表让服务端按真实尺寸重新判定
        onToast(i18n.t('k532bf855', { p0: item.width, p1: item.height }));
        candReqRef.current += 1;
        setCandidates((prev) => ({
          ...prev,
          count: Math.max(0, prev.count - 1),
          items: prev.items.filter((it) => it.id !== id),
        }));
        refresh();
        return;
      }
      onToast(i18n.t('kcfc980d6', { p0: item.width, p1: item.height }));
      // 立即从本页列表移除（该图已达标），不等网络往返，界面马上可见变化
      candReqRef.current += 1; // 作废所有在途请求，避免旧列表把它又加回来
      setCandidates((prev) => ({
        ...prev,
        count: Math.max(0, prev.count - 1),
        items: prev.items.filter((it) => it.id !== id),
      }));
      // 再从服务端拉一次，补上因达到上限而未显示的图片
      refresh();
    } catch (err) {
      onToast(i18n.t('k7af59a2d', { p0: (err as Error).message }), 'error');
    } finally {
      setProcessing((p) => {
        const n = new Set(p);
        n.delete(id);
        return n;
      });
    }
  };

  const doAll = async () => {
    if (!candidates.items.length) return;
    if (!(await ensureHardware(hardwareFeatureForModel(model)))) return;
    if (
      isAi &&
      !(await confirmDialog(i18n.t('k9717a0e9', { p0: candidates.count })))
    ) {
      return;
    }
    const pre = await askFormatConvert(candidates.items.map((i) => i.id));
    if (!pre.run) return;
    try {
      const st = await api.enhanceJobStart(
        candidates.items.map((i) => i.id),
        model,
        targetRef.current,
        pre.allowConvert
      );
      setJob(st);
    } catch (err) {
      onToast(i18n.t('kd96e3f54', { p0: (err as Error).message }), 'error');
    }
  };

  const cancelJob = async () => {
    if (cancelBusy) return;
    setCancelBusy(true);
    try {
      const st = await api.enhanceJobCancel();
      setJob(st);
      onToast(i18n.t('k7156f40a'));
    } catch (err) {
      onToast(i18n.t('kd96e3f54', { p0: (err as Error).message }), 'error');
    } finally {
      setCancelBusy(false);
    }
  };

  const installAi = async () => {
    if (aiBusy || aiStatus?.downloading) return;
    setAiBusy(true);
    try {
      await api.aiUpscaleInstall();
      const st = await api.aiUpscaleStatus();
      setAiStatus(st);
      onToast(i18n.t('k1ee08f4b'));
    } catch (err) {
      // 启动下载失败（磁盘/网络/服务未响应）不能静默：按钮恢复后用户要看到原因
      onToast(i18n.t('kd96e3f54', { p0: (err as Error).message }), 'error');
    } finally {
      setAiBusy(false);
    }
  };

  const standardLabel = standards.find((s) => s.key === target)?.label || target;
  // 下拉只列「这台机器上真能跑」的模型：未下载的二十多项全列出来，
  // 用户看到的是一长串「（未安装）」，既选不了也看不出推荐哪个。
  // 已装的高阶模型收进「更多模型」，默认视线只落在推荐档。
  const aiOptions = models.ai.filter((m) => m.available || m.id === model);
  const aiCore = aiOptions.filter((m) => m.tier !== 'extra');
  const aiExtra = aiOptions.filter((m) => m.tier === 'extra');
  // 内置四档只是插值 + 锐化，必须自己把话说清楚：像素变多但在「细节」上没有增益
  const builtinModel = models.builtin.find((m) => m.id === model);
  const modelDesc =
    builtinModel?.desc ||
    models.ai.find((m) => m.id === model)?.desc ||
    models.remote.find((r) => `remote:${r.id}` === model)?.name ||
    '—';

  // 跳过的（已达标）也算已处理，否则进度条会停在半路
  const jobHandled = job ? job.done + (job.skipped || 0) + job.failed : 0;
  const progressPct = job ? Math.round((jobHandled / Math.max(1, job.total)) * 100) : 0;
  // 自动档决策：内容类型 id 走词条，未知 id 原样展示（后端新增类型也不至于空白）
  const plan = job?.currentPlan || null;
  const planKindLabel = plan?.kind ? i18n.t(KIND_KEYS[plan.kind] || plan.kind) : '';
  const elapsedText = job?.startedAt ? fmtDuration(Date.now() - Date.parse(job.startedAt)) : '';
  const currentPct = Math.round((job?.currentProgress || 0) * 100);
  const currentPos = job ? Math.min(jobHandled + 1, Math.max(1, job.total)) : 0;

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">{i18n.t('kfd5e4c21')}</h1>
          <div className="page-sub">
            {i18n.t('k5276785e')}
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span className="label" style={{ fontSize: 11 }}>{i18n.t('kac78e34e')}</span>
          <select
            className="select"
            value={target}
            onChange={(e) => changeTarget(e.target.value)}
            disabled={!!job?.running}
            title={i18n.t('k9bda5c75')}
          >
            {standards
              .filter((s) => s.key !== 'custom')
              .map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
          </select>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <select className="select" value={model} onChange={(e) => setModel(e.target.value)} disabled={!!job?.running}>
            <optgroup label={i18n.t('kef42ed9d')}>
              {models.builtin.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}（插值）
                </option>
              ))}
            </optgroup>
            <optgroup label={i18n.t('k40f0918b')}>
              {aiCore.map((m) => (
                <option key={m.id} value={m.id} disabled={!m.available}>
                  {m.label}
                  {m.available ? '' : i18n.t('k6e8eee75')}
                </option>
              ))}
            </optgroup>
            {aiExtra.length > 0 && (
              <optgroup label={i18n.t('k5a36007d')}>
                {aiExtra.map((m) => (
                  <option key={m.id} value={m.id} disabled={!m.available}>
                    {m.label}
                    {m.available ? '' : i18n.t('k6e8eee75')}
                  </option>
                ))}
              </optgroup>
            )}
            {(models.repair || []).length > 0 && (
              <optgroup label={i18n.t('k857b0ebb')}>
                {(models.repair || []).map((m) => (
                  <option key={m.id} value={m.id} disabled={!m.available}>
                    {m.label}
                    {m.available ? '' : i18n.t('k6e8eee75')}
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
          <button className="btn" onClick={refresh} disabled={!!job?.running} title={i18n.t('ka6ddc9a2')}>
            <IconRefresh /> {i18n.t('k694fc5ef')}
          </button>
          {job?.running ? (
            <button className="btn danger" disabled={cancelBusy} onClick={cancelJob}>
              {cancelBusy ? i18n.t('k768bbcdb') : i18n.t('k1f8868a5')}
            </button>
          ) : (
            <button
              className="btn primary"
              disabled={!candidates.items.length}
              title={!candidates.items.length ? i18n.t('ka0ef75e8') : i18n.t('k381f9d45')}
              onClick={doAll}
            >
              <IconWand /> 一键增强全部（{candidates.items.length}）
            </button>
          )}
        </div>
      </div>

      {isAi && !models.aiInstalled && (
        <div className="missing-banner" style={{ marginBottom: 14 }}>
          <div className="missing-banner-text">
            <b><IconWarning size={13} /> {i18n.t('kb46a2579')}</b>
            <p>{i18n.t('k4f61dc40')}</p>
          </div>
          <div className="missing-banner-actions">
            <button
              className="btn sm primary"
              disabled={aiBusy || aiStatus?.downloading}
              title={aiStatus?.downloading ? i18n.t('ka5c35bc3') : i18n.t('k1cda8bff')}
              onClick={installAi}
            >
              {aiStatus?.downloading
                ? aiStatus.progress >= 0
                  ? i18n.t('ke8ffc780', { p0: aiStatus.progress })
                  : i18n.t('k0164eeb4')
                : aiBusy
                  ? i18n.t('k768bbcdb')
                  : i18n.t('kf2109a17')}
            </button>
          </div>
        </div>
      )}

      {aiStatus?.downloading && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="label">{i18n.t('kcb5a7ced')}</div>
          {/* 进度未知（拿不到 Content-Length）时不画进度条，只留已下载体积的文字说明 */}
          {aiStatus.progress >= 0 && (
            <div className="enh-progress" style={{ marginTop: 8 }}>
              <div style={{ width: `${aiStatus.progress}%` }} />
            </div>
          )}
          <div className="hint" style={{ marginTop: 6 }}>
            {aiStatus.message} · 下载期间可继续浏览其他页面
          </div>
        </div>
      )}

      {job?.running && (
        <div className="card enh-job" style={{ marginBottom: 14 }}>
          <div className="label">
            增强进行中：{jobHandled} / {job.total}（{progressPct}%）
            {job.skipped ? i18n.t('k61a2b59a', { p0: job.skipped }) : ''}
            {job.failed ? i18n.t('k1b84532a', { p0: job.failed }) : ''}
          </div>
          <div className="enh-progress" style={{ marginTop: 8 }}>
            <div style={{ width: `${progressPct}%` }} />
          </div>
          {/* 当前这张大图的独立进度：一张 8K 图能跑几分钟，只有整批进度看不出是卡住还是在跑 */}
          {job.currentId != null && !job.currentIndeterminate && (
            <div
              className="enh-progress enh-progress-sub"
              style={{ marginTop: 6 }}
              title={i18n.t('k881dfa18', { p0: currentPct })}
            >
              <div style={{ width: `${currentPct}%` }} />
            </div>
          )}
          <div className="hint" style={{ marginTop: 6 }}>
            正在处理：{job.currentTitle || i18n.t('kaea8b780', { p0: job.currentId })}
            {job.currentIndeterminate
              ? i18n.t('kd058d034')
              : job.currentProgress > 0
                ? i18n.t('k16762c50', { p0: currentPct })
                : ''}
          </div>
          <div className="enh-job-meta">
            <span className="enh-plan-chip">{i18n.t('ka6c3daac', { p0: currentPos, p1: job.total })}</span>
            {/* 自动档的决策如实展示：为什么选了这个人像模型 / 有没有先降噪，不让用户猜黑盒 */}
            {planKindLabel && (
              <span className="enh-plan-chip">{i18n.t('kb53f0ae1', { p0: planKindLabel })}</span>
            )}
            {plan?.model && <span className="enh-plan-chip">{i18n.t('k6c4cd555', { p0: plan.model })}</span>}
            {!!plan?.detail && (
              <span className="enh-plan-chip ok">{i18n.t('kecff476d', { p0: plan.detail })}</span>
            )}
            {plan?.twoStage && (
              <span className="enh-plan-chip warn">{i18n.t('k54d8ff9b')}</span>
            )}
            {plan?.adaptive && plan?.repair && (
              <span className="enh-plan-chip ok" title={plan.reason || undefined}>
                {plan.repair}
              </span>
            )}
            {plan?.adaptive && plan?.finish && (
              <span
                className="enh-plan-chip ok"
                title={plan.reason || undefined}
              >
                {i18n.t('kAdaptiveParams', {
                  p0: plan.finish.sharpen,
                  p1: plan.finish.denoise
                    ? i18n.t(plan.finish.denoise === 'strong' ? 'kDenoiseStrong' : plan.finish.denoise === 'mild' ? 'kDenoiseMild' : 'kDenoiseNormal')
                    : i18n.t('kDenoiseOff'),
                  p2: plan.finish.clahe || 0,
                })}
              </span>
            )}
            <span className="enh-job-time">{i18n.t('kd0e28729', { p0: elapsedText })}</span>
          </div>
        </div>
      )}

      {job && !job.running && job.total > 0 && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="label">
            上次任务：成功 {job.done} 张{job.skipped ? i18n.t('k342d9d9c', { p0: job.skipped }) : ''}
            {job.failed ? i18n.t('kfb601e6f', { p0: job.failed }) : ''}
          </div>
          {job.failures.length > 0 && (
            <div className="hint" style={{ marginTop: 6 }}>
              失败原因示例：{job.failures[0].error}
            </div>
          )}
        </div>
      )}

      <div className="card" style={{ marginBottom: 14, display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'center' }}>
        <div>
          <div className="label">{i18n.t('k7d472d65')}</div>
          <div className="value">{standardLabel}</div>
          <div className="hint" style={{ marginTop: 2, maxWidth: 260 }}>
            {i18n.t('kc0aa8acf')}
          </div>
        </div>
        <div>
          <div className="label">{i18n.t('k5204cc35')}</div>
          <div className="value" style={{ color: candidates.count ? 'var(--warn)' : 'var(--ok)' }}>
            {candidates.count} 张
          </div>
        </div>
        {candidates.count > candidates.items.length && (
          <div className="hint" style={{ maxWidth: 200 }}>
            列表最多加载 {candidates.items.length} 张，已显示最小的那些，其余处理完会自动补上
          </div>
        )}
        <div style={{ flex: 1, minWidth: 220 }}>
          <div className="label">{i18n.t('ke18ae875')}</div>
          <div className="hint">
            {builtinModel ? `${builtinModel.engineLabel || i18n.t('kc042c84f')} · ${modelDesc}` : modelDesc}
          </div>
          {builtinModel && (
            <div className="hint" style={{ marginTop: 2, color: 'var(--warn)' }}>
              {i18n.t('k80007f67')}
            </div>
          )}
        </div>
        {models.aiInstalled && (
          <div>
            <div className="label">{i18n.t('k6ce742e0')}</div>
            <div className="hint">{aiStatus?.gpu || i18n.t('k0cbe8ecb')}</div>
          </div>
        )}
        <div className="hint" style={{ maxWidth: 320 }}>
          {models.aiInstalled
            ? i18n.t('kb098d6f5')
            : i18n.t('kd0297a3f')}
        </div>
      </div>

      {!candidates.items.length && (
        <div className="empty">
          <div className="big"><IconWand size={42} /></div>
          <h3>{i18n.t('kbbb8517a')}</h3>
          <p>{i18n.t('k981d390c')}</p>
        </div>
      )}

      <div className="enh-grid">
        {candidates.items.map((item: ImageItem) => (
          <div className="enh-card" key={item.id}>
            <img src={item.thumbUrl} alt={item.title} loading="lazy" />
            <div className="enh-meta">
              <span className="tag-pill warn">
                {item.width}×{item.height}
              </span>
              <span className="enh-arrow">→</span>
              <span className="tag-pill ok">{standardLabel.split('（')[0]}</span>
            </div>
            <button
              className="btn sm primary"
              disabled={processing.has(item.id) || !!job?.running || (isAi && !models.aiInstalled)}
              title={
                isAi && !models.aiInstalled
                  ? i18n.t('k4545bdb3')
                  : job?.running
                    ? i18n.t('ka56e02ce')
                    : processing.has(item.id)
                      ? i18n.t('k9f79db2e')
                      : undefined
              }
              onClick={() => doEnhance(item.id)}
            >
              <IconWand /> {processing.has(item.id) ? i18n.t('k15b69940') : i18n.t('k9a5e2729')}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
