﻿// @ts-check
// 画质增强路由：内置标准档位、AI 超分、Swin2SR、cugan、matting、线上服务测试（从 app.js 拆出）
import * as aiUpscale from '../ai-upscale.js';
import * as enhanceJob from '../enhance-job.js';
import * as lib from '../library.js';
import { buildEnhancePlan, installedUpscaleModels, isDeblurModel } from '../lib/enhance.js';
import { catalogItem } from '../lib/model-catalog.js';
import * as deblur from '../lib/deblur.js';
import * as srDeep from '../sr-deep.js';
import { getSettings } from '../db.js';
import { logOp } from '../oplog.js';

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
      const cfg = getSettings().enhance || {};
      const ai = aiUpscale.aiStatus();
      const aiUsable = ai.installed && ai.usable !== false;
      // 第二档（transformers/Swin2SR）走的是另一套运行库，是否可点要单独判
      const deep = srDeep.srStatus();
      const deepRuntime = srDeep.srRuntimeStatus();
      // 分层跟着下载中心那份清单走，避免两处各写一套「谁是推荐」而漂移；
      // 运行库内置档 / CUGAN 这类不在清单里的引擎一律按推荐处理
      const tierOf = (id) => catalogItem(id)?.tier || 'core';
      res.json({
        builtin: lib.ENHANCE_MODELS,
        remote: cfg.remoteServices || [],
        // 内置 Real-ESRGAN 模型 + 社区模型（未安装的会标注，可在设置页一键安装）
        ai: [
          ...ai.models.map((m) => ({ ...m, available: aiUsable, tier: tierOf(m.id) })),
          ...ai.community.map((m) => ({ ...m, available: aiUsable && m.installed, tier: tierOf(m.id) })),
          ...ai.cugan.models.map((name) => ({
            id: `cugan:${name}`,
            name,
            label: `Real-CUGAN · ${name}`,
            desc: '带降噪档位，适合噪点重的图（两级流程自动使用）',
            maxScale: 2,
            available: aiUsable && ai.cugan.installed,
            // 它是自动两级流程的前置引擎，手动选属于进阶用法，不占默认下拉
            tier: 'extra',
          })),
          // 第二档：Transformer 系（高画质·慢），首次使用自动下载模型
          ...deep.models.map((m) => ({
            id: m.id,
            name: m.repo,
            label: m.label,
            desc: `${m.desc}（高画质·慢${m.downloaded ? '' : '，首次使用需下载'}）`,
            maxScale: m.scale,
            available: m.available,
            unavailableReason: m.unavailableReason,
            tier: tierOf(m.id),
          })),
        ],
        // 细节修复（锐化 / 去模糊）：不放大尺寸，专门处理「分辨率够高但发糊」的图
        repair: deblur.deblurModels().map((m) => ({ ...m, tier: tierOf(m.id) })),
        aiInstalled: ai.installed,
        cugan: ai.cugan,
        deepRuntime,
      });
    }
  );

  // 自动档预演：不给图片就返回「本机可用的资源」，给 id 则返回这张图会被怎么处理。
  // 界面据此解释「为什么选了这个人像模型」，而不是让用户猜黑盒。
  app.get(
    '/api/enhance/plan/:id',
    asyncRoute(async (req, res) => {
      const id = Number(req.params.id);
      const row = lib.getImage(id);
      if (!row) return res.status(404).json({ error: '图片不存在' });
      const plan = await buildEnhancePlan(row);
      res.set('Cache-Control', 'no-store');
      res.json({
        ok: true,
        installed: installedUpscaleModels(),
        plan: {
          kind: plan.kind,
          confidence: plan.confidence,
          model: plan.model,
          reason: plan.reason,
          twoStage: plan.twoStage,
          denoise: plan.denoise,
          finish: plan.finish,
          detail: plan.detail,
          metrics: plan.metrics,
        },
      });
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

  // 增强后台任务（AI 单张耗时较长，批量异步 + 轮询）
  app.get('/api/enhance/job', (_req, res) => res.json(enhanceJob.jobStatus()));

  app.post(
    '/api/enhance/job/start',
    asyncRoute(async (req, res) => {
      const ids = (req.body?.ids || []).map(Number).filter(Boolean);
      const model = String(req.body?.model || getSettings().enhance?.model || 'ai-auto');
      const standard = req.body?.standard;
      res.json({ ok: true, ...enhanceJob.startJob(ids, model, standard) });
    })
  );

  app.post('/api/enhance/job/cancel', (_req, res) => res.json({ ok: true, ...enhanceJob.cancelJob() }));

  app.post(
    '/api/enhance/:id',
    asyncRoute(async (req, res) => {
      const id = Number(req.params.id);
      const model = String(req.body?.model || '');
      try {
        const settings = getSettings().enhance || {};
        let item;
        // 实际用了哪个模型要能从结果里看到：自动档会改写成具体模型，
        // 以前只回 item，用户只能靠「快得像没跑」猜，排查时无从下手
        let appliedModel = model || settings.model || 'ai-auto';
        const startedAt = Date.now();
        if (model.startsWith('remote:')) {
          const svc = (settings.remoteServices || []).find((s) => `remote:${s.id}` === model);
          if (!svc) return res.status(400).json({ error: '指定的线上服务不存在' });
          item = await lib.enhanceImageRemote(id, svc);
        } else {
          item = await lib.enhanceImage(id, appliedModel, {
            standard: req.body?.standard,
            onPlan: (plan) => {
              appliedModel = plan.model;
            },
          });
        }
        // 已达标时底层什么都不做：如实回 noop，别让前端弹「已增强至 W×H」却没变化
        const noop = Boolean(item && item.noop);
        if (noop) delete item.noop; // 标记只在本层用，不混进 ImageItem
        const elapsed = Date.now() - startedAt;
        if (!noop) {
          console.log(
            `[enhance] id=${id} model=${appliedModel} -> ${item.width}x${item.height} ${Math.round(elapsed / 1000)}s`
          );
        }
        // 细节修复不改变分辨率：不能沿用「已增强至 W×H」这种听起来像放大的提示
        const deblurred = isDeblurModel(appliedModel);
        res.json({
          ok: true,
          noop,
          message: noop
            ? '已是目标分辨率，无需增强'
            : deblurred
              ? `细节修复完成（${item.width}×${item.height}，分辨率未改变）`
              : '',
          model: appliedModel,
          elapsed,
          item,
        });
      } catch (err) {
        res.status(500).json({ error: err.message || '增强失败' });
      }
    })
  );

  app.post(
    '/api/enhance/batch',
    asyncRoute(async (req, res) => {
      const ids = (req.body.ids || []).map(Number).filter(Boolean);
      const model = String(req.body?.model || getSettings().enhance?.model || 'ai-auto');
      const standard = req.body?.standard;
      const results = [];
      let success = 0;
      let skipped = 0; // 已达标、未改动：以前会和真正增强的一起算进 success
      for (const id of ids) {
        try {
          const settings = getSettings().enhance || {};
          let item;
          if (model.startsWith('remote:')) {
            const svc = (settings.remoteServices || []).find((s) => `remote:${s.id}` === model);
            if (!svc) throw new Error('线上服务不存在');
            item = await lib.enhanceImageRemote(id, svc);
          } else {
            item = await lib.enhanceImage(id, model, { standard });
          }
          const noop = Boolean(item && item.noop);
          if (noop) delete item.noop;
          results.push({ id, ok: true, noop, item });
          if (noop) skipped++;
          else success++;
        } catch (err) {
          results.push({ id, ok: false, error: String((err && err.message) || err) });
        }
      }
      res.json({ ok: true, success, skipped, total: ids.length, results });
    })
  );

  app.post(
    '/api/images/batch',
    asyncRoute(async (req, res) => {
      const ids = (req.body.ids || []).map(Number).filter(Boolean);
      const action = req.body.action;
      let affected = 0;
      // 批量操作全部记进撤销栈：删除/打标/收藏以前都不可回滚，误点一次几百张就废了
      const tagChanges = [];
      const favChanges = [];
      const trashed = [];
      for (const id of ids) {
        const row = lib.getImage(id);
        if (!row) continue;
        if (action === 'favorite') {
          favChanges.push({ id, before: !!row.favorite });
          lib.setFavorite(id, true);
        } else if (action === 'unfavorite') {
          favChanges.push({ id, before: !!row.favorite });
          lib.setFavorite(id, false);
        } else if (action === 'delete') {
          const r = await lib.removeImage(id);
          if (r.ok) trashed.push(id);
        } else if (action === 'addTag' && req.body.tag) {
          const tags = row.tags ? row.tags.split(',').filter(Boolean) : [];
          const tag = String(req.body.tag).trim();
          if (tag && !tags.includes(tag)) {
            tagChanges.push({ id, before: row.tags || '' });
            lib.setTags(id, [...tags, tag]);
          }
        }
        affected++;
      }
      if (tagChanges.length) {
        logOp({ op: 'tags', summary: `批量打标「${req.body.tag}」${tagChanges.length} 张`, payload: { items: tagChanges } });
      }
      if (favChanges.length) {
        logOp({
          op: 'favorite',
          summary: `${action === 'favorite' ? '收藏' : '取消收藏'} ${favChanges.length} 张`,
          payload: { items: favChanges },
        });
      }
      if (trashed.length) {
        logOp({ op: 'trash', summary: `批量删除 ${trashed.length} 张`, payload: { imageIds: trashed } });
      }
      res.json({ ok: true, affected });
    })
  );
}
