﻿// @ts-check
// 画质增强路由：内置标准档位、AI 超分、Swin2SR、cugan、matting、线上服务测试（从 app.js 拆出）
import * as aiUpscale from '../ai-upscale.js';
import * as enhanceJob from '../enhance-job.js';
import * as lib from '../library.js';
import * as srDeep from '../sr-deep.js';
import * as enhanceService from '../lib/enhance-service.js';
import { getSettings } from '../db.js';

export function register(app, ctx) {
  const { asyncRoute } = ctx;
let upscaleChecking = false;

  app.get(
    '/api/enhance/standards',
    (_req, res) => {
      res.json({
        // 带上宽高：前端要按目标像素量提示「超过 4K 会明显更慢」，不能只给个 key
        standards: Object.entries(lib.ENHANCE_STANDARDS).map(([key, v]) => ({
          key,
          label: v.label,
          width: v.width,
          height: v.height,
        })),
        config: getSettings().enhance || {},
      });
    }
  );

  app.get(
    '/api/enhance/candidates',
    asyncRoute(async (req, res) => {
      const standard = String(req.query.standard || getSettings().enhance?.standard || '2k');
      const items = lib.listBelowStandard(standard);
      // 尺寸会随增强变化，禁止任何缓存
      res.set('Cache-Control', 'no-store');
      // count 是真实总数（items 可能因上限被截断）
      res.json({ standard, count: lib.countBelowStandard(standard), items });
    })
  );

  app.get(
    '/api/enhance/models',
    (_req, res) => {
      res.json(enhanceService.enhanceModelsPayload());
    }
  );

  // 自动档预演：不给图片就返回「本机可用的资源」，给 id 则返回这张图会被怎么处理。
  // 界面据此解释「为什么选了这个人像模型」，而不是让用户猜黑盒。
  app.get(
    '/api/enhance/plan/:id',
    asyncRoute(async (req, res) => {
      const payload = await enhanceService.enhancePlanPayload(Number(req.params.id));
      if (!payload) return res.status(404).json({ error: '图片不存在' });
      res.set('Cache-Control', 'no-store');
      res.json(payload);
    })
  );

  // AI 超分运行库状态 / 安装 / 自检
  app.get('/api/ai/upscale/status', (_req, res) => {
    const st = aiUpscale.aiStatus();
    // 已安装但还没自检过 → 后台补一次自检（记录显卡名与可用性）
    if (st.installed && st.usable === null && !upscaleChecking) {
      upscaleChecking = true;
      aiUpscale.selfTest().finally(() => {
        upscaleChecking = false;
      });
    }
    res.json(st);
  });

  // 安装社区模型（param + bin，各几 MB）：后台下载立刻返回，进度/结果走 job 心跳（aiUp）。
  // 以前同步等整个下载，请求挂着不动，界面上按钮毫无反馈，用户以为点了没反应。
  app.post(
    '/api/ai/upscale/install-model',
    (req, res) => {
      const modelId = String(req.body?.id || '');
      if (!modelId) return res.status(400).json({ error: '缺少模型 id' });
      const r = aiUpscale.startCommunityInstall(modelId);
      if (!r.ok) return res.status(400).json({ error: r.error });
      res.json(r);
    }
  );

  // Transformer 超分（Swin2SR）状态与模型下载 / 预热：
  // 下载（几百 MB）走后台，立刻返回，进度/结果走 job 心跳（以前同步等下载，前端 20s 必超时）
  app.get('/api/ai/sr/status', (_req, res) => res.json(srDeep.srStatus()));
  app.post('/api/ai/sr/load', (req, res) => {
    const r = srDeep.startSrLoad(String(req.body?.id || ''));
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.json(r);
  });

  // 安装 Real-CUGAN 运行库（两级增强的降噪前置引擎）：与运行库安装一样后台执行，
  // 进度（含下载 / 解压 / 自检各阶段）走 job 心跳，前端不挂请求干等。
  app.post('/api/ai/upscale/install-cugan', (_req, res) => {
    const st = aiUpscale.aiStatus();
    if (st.downloading) return res.json({ ok: true, busy: true, ...st });
    aiUpscale.installCuganRuntime().catch((err) => console.error('[ai] CUGAN 安装失败', err?.message || err));
    res.json({ ok: true, ...aiUpscale.aiStatus() });
  });

  app.post(
    '/api/ai/upscale/install',
    asyncRoute(async (_req, res) => {
      const st = aiUpscale.aiStatus();
      if (st.downloading) return res.json({ ok: true, ...st });
      // 后台安装，前端轮询状态
      aiUpscale.installRuntime().catch((err) => console.error('[ai] 安装失败', err.message));
      res.json({ ok: true, ...aiUpscale.aiStatus() });
    })
  );

  app.post(
    '/api/ai/upscale/selftest',
    asyncRoute(async (_req, res) => {
      res.json({ ok: true, ...(await aiUpscale.selfTest()) });
    })
  );

  // 线上服务连通性测试（用合成小图跑完整流程，不动真实图片）
  app.post(
    '/api/enhance/remote/test',
    asyncRoute(async (req, res) => {
      res.json(await lib.testRemoteService(req.body?.service || req.body || {}));
    })
  );

  // 增强前预检：哪些图的目标尺寸装不进原格式（如 WebP 8K 竖图），需要用户确认转 JPEG。
  // 纯查库 + 算尺寸，不解码不跑模型；前端据此先弹确认框，再带 allowConvert 重发任务。
  app.post(
    '/api/enhance/preflight',
    asyncRoute(async (req, res) => {
      const ids = (req.body?.ids || []).map(Number).filter(Boolean);
      const model = String(req.body?.model || getSettings().enhance?.model || 'ai-auto');
      res.json({ ok: true, ...enhanceService.enhancePreflight(ids, model, req.body?.standard) });
    })
  );

  // 增强后台任务（AI 单张耗时较长，批量异步 + 轮询）
  app.get('/api/enhance/job', (_req, res) => res.json(enhanceJob.jobStatus()));

  app.post(
    '/api/enhance/job/start',
    asyncRoute(async (req, res) => {
      const ids = (req.body?.ids || []).map(Number).filter(Boolean);
      const model = String(req.body?.model || getSettings().enhance?.model || 'ai-auto');
      const standard = req.body?.standard;
      res.json({ ok: true, ...enhanceJob.startJob(ids, model, standard, !!req.body?.allowConvert) });
    })
  );

  app.post('/api/enhance/job/cancel', (_req, res) => res.json({ ok: true, ...enhanceJob.cancelJob() }));

  app.post(
    '/api/enhance/:id',
    asyncRoute(async (req, res) => {
      try {
        res.json(
          await enhanceService.enhanceOne({
            id: Number(req.params.id),
            model: req.body?.model,
            standard: req.body?.standard,
            allowConvert: !!req.body?.allowConvert,
          })
        );
      } catch (err) {
        // 409 = 目标装不下原格式，需要用户确认转 JPEG 后重试
        const status = err.status || (err.code === 'format_convert_needed' ? 409 : 500);
        res.status(status).json({ error: err.message || '增强失败', code: err.code });
      }
    })
  );

  app.post(
    '/api/enhance/batch',
    asyncRoute(async (req, res) => {
      const ids = (req.body.ids || []).map(Number).filter(Boolean);
      const model = String(req.body?.model || getSettings().enhance?.model || 'ai-auto');
      res.json(
        await enhanceService.enhanceMany({
          ids,
          model,
          standard: req.body?.standard,
          allowConvert: !!req.body?.allowConvert,
        })
      );
    })
  );

  app.post(
    '/api/images/batch',
    asyncRoute(async (req, res) => {
      const ids = (req.body.ids || []).map(Number).filter(Boolean);
      res.json(await enhanceService.applyBatchImageAction({ ids, action: req.body.action, tag: req.body.tag }));
    })
  );
}
