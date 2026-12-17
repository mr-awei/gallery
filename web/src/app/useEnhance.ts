import { useCallback, useEffect, useRef, useState } from 'react';
import { api, quiet } from '../api';
import { ensureHardware, hardwareFeatureForModel } from '../lib/hardware';
import { confirmDialog } from '../components/Dialogs';
import { useJobProgress } from '../hooks/useJobProgress';
import type { EnhanceJobStatus, ImageItem } from '../types';
import type { Toast } from './types';
import i18n from '../i18n';

type Options = {
  patchItem: (updated: ImageItem) => void;
  refreshStats: () => void;
  showToast: Toast;
  /** 增强会改尺寸/缩略图，结束后重拉当前列表 */
  reload?: () => void;
};

/** 本次由这个入口发起的增强：完成后才知道该刷新哪张、该怎么提示 */
type Track = { ids: number[]; primary: number; model: string; standard?: string };

/**
 * 大图预览 / 去模糊的「画质增强」：默认模型从设置读一次。
 *
 * 以前这里直接 await 同步接口：AI 跑 8K 要好几分钟，界面只有一个转圈，
 * 没有进度、不能取消，失败时也只剩一句 toast（甚至被用户错过）。
 * 现在改走后台增强任务（enhance-job）：进度 / 阶段 / 失败原因都从 job 快照来，
 * 由全局进度条呈现，取消能真正 kill 掉 AI 子进程。
 */
export function useEnhance({ patchItem, refreshStats, showToast, reload }: Options) {
  const [enhanceModel, setEnhanceModel] = useState('');
  /** 正在增强的那张图 id（按钮转圈 + 防重复点） */
  const [enhancingId, setEnhancingId] = useState<number | null>(null);
  /** 后台任务快照（进度条数据源） */
  const [enhanceJob, setEnhanceJob] = useState<EnhanceJobStatus | null>(null);
  /** 失败原因：留在进度卡上，用户不点关闭就一直看得到 */
  const [enhanceError, setEnhanceError] = useState('');
  const trackRef = useRef<Track | null>(null);
  const [watching, setWatching] = useState(false);

  // 读取默认增强模型（大图预览里的「画质增强」用它，与设置里保持一致）
  useEffect(() => {
    api
      .enhanceStandards()
      .then((s) => setEnhanceModel(s.config?.model || 'ai-auto'))
      .catch(quiet);
  }, []);

  /** 任务收尾：成功刷新这一张并如实提示；失败把原因留在卡片上，同时弹红色 toast */
  const settle = useCallback(
    async (snap: EnhanceJobStatus) => {
      const track = trackRef.current;
      if (!track) return;
      trackRef.current = null;
      setWatching(false);
      setEnhancingId(null);
      setEnhanceJob(snap);
      if (snap.cancelled) {
        setEnhanceJob(null);
        setEnhanceError('');
        showToast('已取消增强');
        return;
      }
      if (snap.failed > 0) {
        const reason = snap.lastError || '未知原因';
        setEnhanceError(reason);
        // 必须用 error 档：灯箱盖在页面上，普通 toast 容易被忽略
        showToast(i18n.t('k7af59a2d', { p0: reason }), 'error');
        return;
      }
      setEnhanceJob(null);
      setEnhanceError('');
      try {
        const { item } = await api.image(track.primary);
        if (item) patchItem(item);
        if (snap.skipped > 0) {
          showToast(i18n.t('k532bf855', { p0: item?.width ?? 0, p1: item?.height ?? 0 }));
        } else {
          showToast(
            snap.total > 1
              ? `已增强 ${snap.done} 张`
              : i18n.t('kcfc980d6', { p0: item?.width ?? 0, p1: item?.height ?? 0 })
          );
        }
      } catch (err) {
        showToast(`增强完成，但刷新这一张失败：${(err as Error).message}`, 'error');
      }
      refreshStats();
      reload?.();
    },
    [patchItem, refreshStats, reload, showToast]
  );

  const onSnapshot = useCallback(
    (data: { enhance?: EnhanceJobStatus }) => {
      const snap = data?.enhance;
      if (!snap || !trackRef.current) return;
      setEnhanceJob(snap);
      if (!snap.running) void settle(snap);
    },
    [settle]
  );

  const poll = useCallback(async () => {
    if (!trackRef.current) return;
    const snap = await api.enhanceJob();
    setEnhanceJob(snap);
    if (!snap.running) void settle(snap);
  }, [settle]);

  useJobProgress(onSnapshot, poll, watching);

  /** 启动后台增强：ids 可以是一张（灯箱）也可以是一批（批量去模糊） */
  const startEnhance = useCallback(
    async (ids: number[], primary: number, standard?: string, model?: string) => {
      if (trackRef.current) {
        showToast('已有增强任务正在进行，等它跑完再试', 'error');
        return;
      }
      const chosenModel = model || enhanceModel || 'ai-auto';
      // 默认模型可能被设成 AI 档：开跑前过一遍硬件门槛，不够就先把原因摊开
      if (!(await ensureHardware(hardwareFeatureForModel(chosenModel)))) return;
      setEnhanceError('');
      // 目标尺寸装不进原格式（如 WebP 选 8K）时，先问用户是否转 JPEG ——
      // 以前这里直接静默失败/报错就结束了，转格式本该是软件自己解决的问题
      let allowConvert = false;
      try {
        const pre = await api.enhancePreflight(ids, chosenModel, standard);
        if (pre.blocked?.length) {
          showToast(pre.blocked[0].reason, 'error');
          return;
        }
        if (pre.convert?.length) {
          const first = pre.convert[0];
          const msg =
            pre.convert.length === 1
              ? `这张图是 ${first.from.toUpperCase()}，增强后会得到 ${first.outWidth}×${first.outHeight}，` +
                `超过 ${first.from.toUpperCase()} 单边上限，直接保存会失败。\n\n` +
                `是否转成 ${first.to.toUpperCase()} 后继续增强？扩展名会变为 .${first.to}，原文件将被替换。`
              : `有 ${pre.convert.length} 张图的目标尺寸超过原格式上限，需要转成 JPEG 才能保存。\n\n` +
                `是否继续？这些图的扩展名会变为 .jpg，原文件将被替换。`;
          if (!(await confirmDialog(msg))) return;
          allowConvert = true;
        }
      } catch (err) {
        // 预检失败不阻断：放行后由后端再判一次（后端会带 code 拒绝并给出原因）
        console.warn('[enhance] 预检失败，继续尝试', err);
      }
      try {
        const snap = await api.enhanceJobStart(ids, chosenModel, standard, allowConvert);
        trackRef.current = { ids, primary, model: chosenModel, standard };
        setEnhanceJob(snap);
        setEnhancingId(primary);
        setWatching(true);
      } catch (err) {
        showToast(i18n.t('k7af59a2d', { p0: (err as Error).message }), 'error');
      }
    },
    [enhanceModel, showToast]
  );

  const enhanceOne = useCallback(
    (item: ImageItem, standard?: string, model?: string) => startEnhance([item.id], item.id, standard, model),
    [startEnhance]
  );

  const enhanceMany = useCallback(
    (items: ImageItem[], standard?: string, model?: string) =>
      startEnhance(
        items.map((x) => x.id),
        items[0]?.id ?? 0,
        standard,
        model
      ),
    [startEnhance]
  );

  /** 取消：后台会把取消信号传进所有增强/去模糊路径；这里立刻进入「正在取消…」并高频确认收尾 */
  const cancelEnhance = useCallback(async () => {
    const track = trackRef.current;
    if (!track) return;
    try {
      const snap = await api.enhanceJobCancel();
      setEnhanceJob(snap);
      if (!snap.running) {
        void settle(snap);
        return;
      }
      // 取消接口先返回 running=true，真正收尾在后台 run() 的下一拍；快速轮询避免用户等 5~10 秒
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 150));
        if (!trackRef.current) return;
        try {
          const s = await api.enhanceJob();
          setEnhanceJob(s);
          if (!s.running) {
            void settle(s);
            return;
          }
        } catch {
          return;
        }
      }
    } catch (err) {
      showToast(`取消失败：${(err as Error).message}`, 'error');
    }
  }, [settle, showToast]);

  /** 关掉失败卡片（下次增强时也会自动清除） */
  const dismissEnhanceError = useCallback(() => {
    setEnhanceError('');
    setEnhanceJob(null);
  }, []);

  return {
    enhanceModel,
    enhancingId,
    enhanceOne,
    enhanceMany,
    enhanceJob,
    enhanceError,
    cancelEnhance,
    dismissEnhanceError,
  };
}
