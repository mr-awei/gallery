import { enhanceImage, enhanceImageRemote, getImage } from './library.js';
import { getLibraryGeneration, getSettings } from './db.js';
import { createJob, finishJob, jobProgress } from './jobs.js';

/**
 * 画质增强后台任务（一次只跑一个）。
 * AI 超分单张可能数秒到数十秒，批量必须异步执行 + 轮询进度，
 * 否则同步 HTTP 请求会超时。
 */

const state = {
  running: false,
  cancelled: false,
  /** @type {AbortController|null} 取消信号：贯穿到 AI 子进程，一张 8K 图跑几分钟也能立刻停 */
  abort: null,
  total: 0,
  done: 0,
  skipped: 0,
  failed: 0,
  model: '',
  standard: '',
  currentId: null,
  currentTitle: '',
  currentProgress: 0,
  /** 当前这张图的进度是否「说不清」（如 Swin2SR 推理阶段拿不到中间进度） */
  currentIndeterminate: false,
  /** 自动档对当前这张图的决策（内容类型 / 模型 / 补细节强度），供界面如实展示 */
  currentPlan: null,
  startedAt: null,
  finishedAt: null,
  lastError: '',
  results: [],
};

export function jobStatus() {
  return {
    running: state.running,
    cancelled: state.cancelled,
    total: state.total,
    done: state.done,
    skipped: state.skipped,
    failed: state.failed,
    model: state.model,
    standard: state.standard,
    currentId: state.currentId,
    currentTitle: state.currentTitle,
    currentProgress: state.currentProgress,
    currentIndeterminate: state.currentIndeterminate,
    currentPlan: state.currentPlan,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    lastError: state.lastError,
    failures: state.results.filter((r) => !r.ok).slice(0, 20),
  };
}

export function startJob(ids, model, standard, allowConvert = false) {
  if (state.running) throw new Error('已有增强任务正在进行');
  if (!ids.length) throw new Error('没有需要增强的图片');
  Object.assign(state, {
    running: true,
    cancelled: false,
    abort: new AbortController(),
    total: ids.length,
    done: 0,
    skipped: 0,
    failed: 0,
    model,
    standard,
    currentId: null,
    currentTitle: '',
    currentProgress: 0,
    currentIndeterminate: false,
    currentPlan: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    lastError: '',
    results: [],
  });
  run(ids, model, standard, !!allowConvert);
  return jobStatus();
}

async function run(ids, model, standard, allowConvert = false) {
  const signal = state.abort?.signal;
  // 任务里的 id 属于启动时的那个库：中途切库后这些 id 在新库里指向别的图，
  // 继续跑会把增强结果写错库，直接中止
  const generation = getLibraryGeneration();
  // 落表：进程重启/崩溃后还能在「任务历史」里看到这批跑过什么、失败在哪
  const jobId = createJob({
    kind: 'enhance',
    title: `画质增强 ${ids.length} 张（${model}）`,
    payload: { ids, model, standard },
    total: ids.length,
  });
  // 中途切库 = 这批 id 在新库里指向别图，必须中止；单独记下来，任务表里标 interrupted 而不是 done
  let interrupted = false;
  for (const id of ids) {
    if (state.cancelled) break;
    if (generation !== getLibraryGeneration()) {
      state.lastError = '已切换资源库，增强任务已中止';
      interrupted = true;
      break;
    }
    state.currentId = id;
    state.currentProgress = 0;
    state.currentIndeterminate = false;
    state.currentPlan = null;
    try {
      const row = getImage(id);
      state.currentTitle = row?.title || `图片 ${id}`;
    } catch {
      state.currentTitle = `图片 ${id}`;
    }
    try {
      const onJobPlan = (plan) => {
        if (state.currentId !== id) return;
        state.currentPlan = {
          kind: plan.kind || '',
          model: plan.model || '',
          detail: plan.detail ?? 0,
          twoStage: !!plan.twoStage,
          reason: plan.reason || '',
          adaptive: !!plan.adaptive,
          repair: String(plan.repair || ''),
          finish: plan.finish
            ? {
                sharpen: Number(plan.finish.sharpen) || 0,
                clahe: Number(plan.finish.clahe) || 0,
                denoise: String(plan.finish.denoise || ''),
              }
            : null,
        };
      };
      let result;
      if (String(model || '').startsWith('remote:')) {
        const cfg = getSettings().enhance || {};
        const svc = (cfg.remoteServices || []).find((s) => `remote:${s.id}` === model);
        if (!svc) throw new Error('指定的线上服务不存在');
        result = await enhanceImageRemote(id, svc, {
          signal,
          onProgress: (p, info) => {
            if (state.currentId !== id) return;
            state.currentProgress = p;
            state.currentIndeterminate = !!info?.indeterminate;
          },
          onPlan: onJobPlan,
        });
      } else {
        result = await enhanceImage(id, model, {
          standard,
          // 用户已在确认框里同意「格式装不下就转 JPEG」
          allowConvert,
          signal,
          onProgress: (p, info) => {
            if (state.currentId !== id) return;
            state.currentProgress = p;
            state.currentIndeterminate = !!info?.indeterminate;
          },
          onPlan: onJobPlan,
        });
      }
      // 已达标（底层 noop）：不算「增强成功」，单独计数，否则完成提示与画面都不符
      if (result && result.noop) {
        state.skipped++;
        state.results.push({ id, ok: true, noop: true });
      } else {
        state.done++;
        state.results.push({ id, ok: true });
      }
    } catch (err) {
      // 用户取消导致的报错不算「这张图增强失败」：子进程被 kill 会带非 0 退出码回来
      if (err?.name === 'AbortError' || state.cancelled) {
        state.lastError = '已取消';
        break;
      }
      state.failed++;
      state.lastError = String((err && err.message) || err);
      state.results.push({ id, ok: false, error: state.lastError });
    }
    state.currentProgress = 0;
    state.currentIndeterminate = false;
    jobProgress(jobId, {
      done: state.done,
      total: state.total,
      failed: state.failed,
      progress: Math.round(((state.done + state.skipped + state.failed) / Math.max(1, ids.length)) * 100),
      message: state.currentTitle ? `处理中：${state.currentTitle}` : '',
    });
  }
  state.running = false;
  state.abort = null;
  state.currentId = null;
  state.currentTitle = '';
  state.currentProgress = 0;
  state.currentIndeterminate = false;
  state.finishedAt = new Date().toISOString();
  finishJob(jobId, {
    status: state.cancelled ? 'canceled' : interrupted ? 'interrupted' : state.failed > 0 && state.done === 0 ? 'failed' : 'done',
    error: state.lastError,
    result: { done: state.done, skipped: state.skipped, failed: state.failed },
  });
}

export function cancelJob() {
  if (state.running) {
    state.cancelled = true;
    // 只置标志位要等这张图跑完（大图好几分钟），abort 才能立刻 kill 子进程
    state.abort?.abort();
  }
  return jobStatus();
}
