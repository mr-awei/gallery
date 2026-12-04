// @ts-check
// 格式转换路由：格式能力表、转换前预检、批量任务、进度与取消。
//
// 「不静默降级」原则：目标格式会丢透明/降位深/只取第一帧/有损时，start 一律 409 带明细，
// 前端明确征得同意后带 acknowledged=true 才会真正执行。
import * as convertJob from '../convert-job.js';
import { preflightConvert } from '../lib/convert.js';
import { CONVERT_FORMATS, getFormat } from '../lib/convert-formats.js';
import { detect } from '../lib/imagemagick.js';

export function register(app, ctx) {
  const { asyncRoute } = ctx;

  app.get(
    '/api/convert/formats',
    asyncRoute(async (req, res) => {
      // ?refresh=1：用户跑完 fetch:magick 后点「重新检测」必须真的重新探测，
      // 否则 detect() 会把「不可用」一直缓存到进程重启
      const st = await detect({ refresh: String(req.query.refresh || '') === '1' });
      res.set('Cache-Control', 'no-store');
      res.json({
        ok: true,
        magick: {
          available: st.available,
          version: st.version,
          error: st.error,
          quantum: st.quantum,
          hdri: st.hdri,
        },
        formats: CONVERT_FORMATS,
      });
    })
  );

  // 预检：哪些图会「变样」、哪些已经是目标格式、哪些读不了。不解码整图，只读文件头。
  app.post(
    '/api/convert/preflight',
    asyncRoute(async (req, res) => {
      const ids = (req.body?.ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
      const to = String(req.body?.to || '').toLowerCase();
      if (!ids.length) return res.status(400).json({ error: '没有选中图片' });
      if (!getFormat(to)) return res.status(400).json({ error: `不支持的格式：${to || '（空）'}` });
      const r = await preflightConvert(ids, to);
      res.set('Cache-Control', 'no-store');
      res.json({
        ok: true,
        target: r.target,
        items: r.items,
        blocked: r.blocked,
        warningItems: r.items.filter((i) => i.warnings?.length).length,
        sameItems: r.items.filter((i) => i.skip === 'same').length,
      });
    })
  );

  app.post(
    '/api/convert/start',
    asyncRoute(async (req, res) => {
      const ids = (req.body?.ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
      const to = String(req.body?.to || '').toLowerCase();
      if (!ids.length) return res.status(400).json({ error: '没有选中图片' });
      if (!getFormat(to)) return res.status(400).json({ error: `不支持的格式：${to || '（空）'}` });
      const mode = req.body?.mode === 'overwrite' ? 'overwrite' : 'copy';
      // 副本可以让用户自己挑保存位置（空 = 原图同目录）；覆盖模式忽略这个字段
      const outDir = mode === 'copy' && typeof req.body?.outDir === 'string' ? req.body.outDir.trim() : '';
      const st = await detect();
      if (!st.available) return res.status(503).json({ error: st.error });

      const pf = await preflightConvert(ids, to);
      const warningItems = pf.items.filter((i) => i.warnings?.length);
      // 有会变样的图且用户没确认 → 409 把明细带回去，界面弹确认框
      if (warningItems.length && !req.body?.acknowledged) {
        return res.status(409).json({
          error: '目标格式会让部分图片发生变化，需要确认后继续',
          code: 'convert_confirm',
          target: pf.target,
          items: warningItems,
          blocked: pf.blocked,
          sameItems: pf.items.filter((i) => i.skip === 'same').length,
        });
      }
      const runIds = pf.items.filter((i) => !i.skip).map((i) => i.id);
      if (!runIds.length) {
        return res.status(400).json({
          error: pf.blocked.length
            ? `没有可转换的图片：${pf.blocked[0].reason}`
            : '选中的图片都已经是目标格式',
          code: 'convert_nothing',
          blocked: pf.blocked,
        });
      }
      const started = convertJob.startJob(runIds, {
        to,
        mode,
        outDir,
        noCompression: !!req.body?.noCompression,
        background: typeof req.body?.background === 'string' ? req.body.background : '',
      });
      res.json({
        ok: true,
        job: started,
        sameItems: pf.items.filter((i) => i.skip === 'same').length,
        blocked: pf.blocked,
      });
    })
  );

  app.get('/api/convert/status', (_req, res) => res.json(convertJob.jobStatus()));
  app.post('/api/convert/cancel', (_req, res) => res.json({ ok: true, ...convertJob.cancelJob() }));

  // 只重试上一轮失败的项：批量里坏掉两三张时不用整批重跑
  app.post(
    '/api/convert/retry',
    asyncRoute(async (_req, res) => {
      try {
        res.json({ ok: true, job: convertJob.retryFailed() });
      } catch (err) {
        res.status(400).json({ error: /** @type {Error} */ (err).message });
      }
    })
  );
}
