// @ts-check
/**
 * 性能面板接口。
 *
 * GET /api/perf/live → 整机 CPU / 内存 / 事件循环延迟 / 后台队列 / 当前负载等级。
 * 只读、不开 PowerShell、不做重探测：前端每 2 秒拉一次也扛得住。
 * GPU 只报「模型实际跑在哪」（onnx 后端），不编利用率/显存占用这类拿不到的数。
 */
import { perfSnapshot } from '../lib/perf.js';
import { previewQueueStats } from '../lib/preview-queue.js';
import { thumbQueueStats } from '../lib/thumb-queue.js';
import { gpuStatus } from '../lib/onnx-device.js';

export function register(app) {
  app.get('/api/perf/live', (_req, res) => {
    const snap = perfSnapshot();
    const thumb = thumbQueueStats();
    res.set('Cache-Control', 'no-store');
    res.json({
      ...snap,
      queues: {
        preview: previewQueueStats(),
        thumb: {
          pending: thumb.pending,
          running: thumb.running,
          syncRunning: thumb.syncRunning,
          failed: thumb.failed,
        },
      },
      gpu: gpuStatus(),
    });
  });
}
