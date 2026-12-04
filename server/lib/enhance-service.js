// @ts-check
/**
 * 画质增强的业务编排层。
 *
 * 路由只做「取参数 → 调这里 → 回包」，模型清单拼装、单张/批量执行、
 * 远端服务分支、noop 语义与撤销栈记录都在这一层。
 * 这样同一个流程被 HTTP、后台任务或脚本复用时，不必再复制一遍路由里的 if。
 */
import { getSettings } from '../db.js';
import * as lib from '../library.js';
import * as aiUpscale from '../ai-upscale.js';
import * as srDeep from '../sr-deep.js';
import * as deblur from './deblur.js';
import { catalogItem } from './model-catalog.js';
import { buildEnhancePlan, installedUpscaleModels, isDeblurModel, preflightEnhance } from './enhance.js';
import { logOp } from '../oplog.js';

/** 增强页「模型下拉」需要的完整清单 */
export function enhanceModelsPayload() {
  const cfg = getSettings().enhance || {};
  const ai = aiUpscale.aiStatus();
  const aiUsable = ai.installed && ai.usable !== false;
  // 第二档（transformers/Swin2SR）走的是另一套运行库，是否可点要单独判
  const deep = srDeep.srStatus();
  const deepRuntime = srDeep.srRuntimeStatus();
  // 分层跟着下载中心那份清单走，避免两处各写一套「谁是推荐」而漂移；
  // 运行库内置档 / CUGAN 这类不在清单里的引擎一律按推荐处理
  const tierOf = (id) => catalogItem(id)?.tier || 'core';
  return {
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
  };
}

/**
 * 自动档预演：这张图会被怎么处理。
 * 图片不存在返回 null（路由据此回 404）。
 */
export async function enhancePlanPayload(id) {
  const row = lib.getImage(id);
  if (!row) return null;
  const plan = await buildEnhancePlan(row);
  return {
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
  };
}

/** 线上服务模型 id → 服务配置（找不到返回 null，调用方按「不存在」处理） */
function findRemoteService(modelId, settings) {
  return (settings.enhance?.remoteServices || []).find((s) => `remote:${s.id}` === modelId) || null;
}

/** 参数类错误带 400：路由把非 0 的 status 透传出去，行为与拆分前一致 */
function badRequest(message) {
  /** @type {Error & {status?: number}} */
  const err = new Error(message);
  err.status = 400;
  return err;
}

/**
 * 单张增强。
 *
 * 注意事项都保留在这里而不是路由里：
 * - 自动档会改写模型，必须回 appliedModel，否则用户只能靠「快得像没跑」猜；
 * - 已达标时底层什么都不做，要如实回 noop，不能弹「已增强至 W×H」；
 * - 细节修复不改变分辨率，提示语不能写成放大。
 */
export async function enhanceOne({ id, model, standard, allowConvert }) {
  const settings = getSettings().enhance || {};
  // 分支只看调用方显式传的模型（与拆分前一致）；settings.model 只做日志里的实际模型兜底
  const picked = String(model || '');
  let item;
  let appliedModel = picked || settings.model || 'ai-auto';
  const startedAt = Date.now();
  if (picked.startsWith('remote:')) {
    const svc = findRemoteService(picked, { enhance: settings });
    if (!svc) throw badRequest('指定的线上服务不存在');
    item = await lib.enhanceImageRemote(id, svc);
  } else {
    item = await lib.enhanceImage(id, appliedModel, {
      standard,
      // 用户确认过「格式装不下就转 JPEG」才允许改扩展名
      allowConvert: !!allowConvert,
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
  const message = noop
    ? '已是目标分辨率，无需增强'
    : deblurred
      ? `细节修复完成（${item.width}×${item.height}，分辨率未改变）`
      : '';
  return { ok: true, noop, message, model: appliedModel, elapsed, item };
}

/** 批量增强（同步串行）：逐张记录成功/跳过/失败，不因单张失败中断整批 */
export async function enhanceMany({ ids, model, standard, allowConvert }) {
  const settings = getSettings().enhance || {};
  const results = [];
  let success = 0;
  let skipped = 0; // 已达标、未改动：以前会和真正增强的一起算进 success
  for (const id of ids) {
    try {
      const item = await enhancedItemOf({ id, model, standard, settings, allowConvert });
      const noop = Boolean(item && item.noop);
      if (noop) delete item.noop;
      results.push({ id, ok: true, noop, item });
      if (noop) skipped++;
      else success++;
    } catch (err) {
      results.push({ id, ok: false, error: String((err && err.message) || err) });
    }
  }
  return { ok: true, success, skipped, total: ids.length, results };
}

/** 批量里的单张：与 enhanceOne 共用远端分支，但不做提示语/日志（批量结果按张返回） */
async function enhancedItemOf({ id, model, standard, settings, allowConvert }) {
  const picked = String(model || '');
  if (picked.startsWith('remote:')) {
    const svc = findRemoteService(picked, { enhance: settings });
    if (!svc) throw new Error('线上服务不存在');
    return lib.enhanceImageRemote(id, svc);
  }
  return lib.enhanceImage(id, picked || settings.model || 'ai-auto', { standard, allowConvert: !!allowConvert });
}

/**
 * 增强前预检：哪些图的目标尺寸装不进原格式，需要用户确认转 JPEG。
 * 纯查库 + 算尺寸，不解码不跑模型，前端可以放心在点击时同步问一次。
 */
export function enhancePreflight(ids, model, standard) {
  return preflightEnhance(ids, model, standard);
}

/**
 * 批量图片操作（收藏 / 取消收藏 / 删除 / 打标）。
 * 所有改动都记进撤销栈：删除/打标/收藏以前都不可回滚，误点一次几百张就废了。
 */
export async function applyBatchImageAction({ ids, action, tag }) {
  let affected = 0;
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
    } else if (action === 'addTag' && tag) {
      const tags = row.tags ? row.tags.split(',').filter(Boolean) : [];
      const next = String(tag).trim();
      if (next && !tags.includes(next)) {
        tagChanges.push({ id, before: row.tags || '' });
        lib.setTags(id, [...tags, next]);
      }
    }
    affected++;
  }
  if (tagChanges.length) {
    logOp({ op: 'tags', summary: `批量打标「${tag}」${tagChanges.length} 张`, payload: { items: tagChanges } });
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
  return { ok: true, affected };
}
