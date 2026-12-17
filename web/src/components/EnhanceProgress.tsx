import { useEffect, useState } from 'react';
import type { EnhanceJobStatus } from '../types';

type Props = {
  /** 后台增强任务快照（来自 SSE / 兜底轮询） */
  job: EnhanceJobStatus | null;
  /** 失败原因：非空时卡片变成红色错误提示，直到用户关闭 */
  error: string;
  onCancel: () => void;
  onDismiss: () => void;
};

function fmtElapsed(ms: number) {
  const sec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m ? `${m}:${String(s).padStart(2, '0')}` : `${s}s`;
}

/**
 * 增强 / 去模糊的后台任务进度条。
 *
 * 以前点「画质增强 / 去模糊」走同步请求：界面只有一个按钮转圈，8K 大图跑几分钟
 * 期间用户不知道在算什么、能不能停，失败时也可能只闪过一句 toast。
 * 现在统一走后台任务，这里常驻显示：当前这张图的百分比（拿不到进度时用滚动条）、
 * 阶段（自动档决策 / 模型）、已用时间、取消按钮；失败时把原因留在卡片上。
 */
export default function EnhanceProgress({ job, error, onCancel, onDismiss }: Props) {
  const running = !!job?.running;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  if (!job && !error) return null;

  const total = Math.max(1, job?.total || 1);
  const finished = job ? job.done + job.skipped + job.failed : 0;
  const curPct = job ? Math.min(100, Math.max(0, Math.round(job.currentProgress || 0))) : 0;
  // 单张看当前这步的百分比；多张看整批进度
  const pct = total > 1 ? Math.round((finished / total) * 100) : curPct;
  const indeterminate = running && !!job?.currentIndeterminate;
  const failed = !!error && !running;
  const plan = job?.currentPlan;
  const phase =
    plan?.kind === 'repair' ? '细节修复' : plan?.kind === 'ai' ? 'AI 超分' : plan?.model || job?.model || '画质增强';
  const elapsed =
    job?.startedAt && running ? fmtElapsed(now - new Date(job.startedAt).getTime()) : '';

  return (
    <div
      className={`enhance-progress${failed ? ' enhance-progress-failed' : ''}`}
      role="status"
      aria-live="polite"
    >
      <div className="ep-head">
        <span className="ep-title">{failed ? '增强失败' : running ? '正在增强' : '增强完成'}</span>
        <span className="ep-sub">{job?.currentTitle || ''}</span>
        {running ? (
          job?.cancelled ? (
            <span className="ep-hint" role="status">
              正在取消…
            </span>
          ) : (
            <button className="ep-btn" onClick={onCancel}>
              取消
            </button>
          )
        ) : (
          <button className="ep-btn" onClick={onDismiss} aria-label="关闭">
            ✕
          </button>
        )}
      </div>

      {failed ? (
        <div className="ep-error">{error}</div>
      ) : (
        <>
          <div className={`ep-track${indeterminate ? ' indeterminate' : ''}`}>
            <div className="ep-fill" style={{ width: indeterminate ? '35%' : `${pct}%` }} />
          </div>
          <div className="ep-meta">
            <span title={plan?.reason || undefined}>
              {phase}
              {plan?.detail ? ` · 补细节 ${plan.detail}` : ''}
              {plan?.adaptive && plan?.repair ? ` · ${plan.repair}` : ''}
            </span>
            <span>
              {total > 1 ? `第 ${Math.min(finished + 1, total)}/${total} 张 · ` : ''}
              {indeterminate ? '推理中…' : `${pct}%`}
              {elapsed ? ` · 已用 ${elapsed}` : ''}
            </span>
          </div>
          {plan?.adaptive && plan?.finish && (
            <div className="ep-hint" title={plan.reason || undefined}>
              逐图参数：锐化 {plan.finish.sharpen} · 去噪{' '}
              {plan.finish.denoise === 'strong'
                ? '强'
                : plan.finish.denoise === 'normal'
                  ? '标准'
                  : plan.finish.denoise === 'mild'
                    ? '轻'
                    : '关'}{' '}
              · 局部对比 {plan.finish.clahe}
            </div>
          )}
          {running && (
            <div className="ep-hint">
              大图（尤其 8K）耗时较长，可随时取消；关掉灯箱不影响后台继续处理
            </div>
          )}
        </>
      )}
    </div>
  );
}
