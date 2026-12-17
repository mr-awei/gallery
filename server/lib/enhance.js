﻿// @ts-check
// 画质增强：内置模型清单、标准档位判定、本地/AI 超分调用、线上增强服务与连通性测试（从 library.js 拆出）
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { db, getLibraryGeneration, getSettings } from '../db.js';
import { md5Buffer } from './hash.js';
import * as nd from './nondestructive.js';
import { httpFetch } from '../http.js';
import { invalidateQuality } from '../quality.js';
import { removeThumbFiles } from '../thumbs.js';
import { pushEditBackup, clearEditHistory } from './undo.js';
import { aiModelOf, communityModelOf, cuganInstalled, isAiModel, isCommunityModel, listCuganModels, listCommunityModels, runUpscale, aiStatus } from '../ai-upscale.js';
import { runSr, srModelOf, srStatus } from '../sr-deep.js';
import { computePHash } from '../phash.js';
import { aiPassTiling, isHighQualityTarget, needsNative4x, planUpscaleStages } from './upscale-plan.js';
import { AI_GUARD_PIXELS, planAiPipeline, planFinalFit } from './ai-plan.js';
import {
  ENHANCE_STANDARDS,
  getStandardResolution,
  getStandardTarget,
  standardScale,
  meetsStandard,
  orientTarget,
} from './enhance-standards.js';
import { classifyImage, cachedContent } from './content-detect.js';
import * as deblur from './deblur.js';
import { measureDegradation, bytesPerPixel } from './degrade.js';
import { planEnhance } from './enhance-plan.js';
import { tuneAdaptiveFinish } from './enhance-adaptive.js';
import { withDetailFinish, encode, formatFitError, resolveOutputFormat } from './detail-finish.js';
import { tiledUpscale } from './ai-tiled.js';
import * as clip from '../clip.js';
import * as instance from './instance-embed.js';
import { getImage, indexPhash, removeFileRetry, toDTO, translateError, writeFileAtomic } from '../library.js';


/** 内置增强模型：全部基于 sharp 的插值 + 锐化，离线可用、无外部依赖。
 *  放大倍数完全由用户设定的目标分辨率决定，不再有档位上限；
 *  模型只决定插值核与锐化风格。
 *
 *  必须标明这是**插值放大**：像素变多但不会合成新细节，和 AI 超分是两件事。
 *  以前四档都叫「标准增强 / 细节强化」，用户以为是 AI 模型，放大后觉得「糊还是糊」。 */
export const ENHANCE_MODELS = [
  { id: 'ai-auto', label: '自动（识别内容与画质）', desc: '先判断是人物/风景/产品/二次元/文档，再按退化程度挑最佳模型并补细节', engine: 'auto', engineLabel: '内容识别 + 自适应', kernel: 'lanczos3', sharpen: 0, blur: 0 },
  { id: 'sharp-standard', label: '标准增强', desc: '通用清晰放大，保留细节，适合大多数照片', engine: 'resample', engineLabel: '插值放大（非 AI 超分）', kernel: 'lanczos3', sharpen: 0.6, blur: 0 },
  { id: 'sharp-anime', label: '二次元增强', desc: '保边去糊，线条更利落，适合插画/写真', engine: 'resample', engineLabel: '插值放大（非 AI 超分）', kernel: 'lanczos3', sharpen: 1.0, blur: 0 },
  { id: 'sharp-soft', label: '柔和增强', desc: '照片风，抑制噪点与锯齿，过渡更平滑', engine: 'resample', engineLabel: '插值放大（非 AI 超分）', kernel: 'cubic', sharpen: 0.2, blur: 0.5 },
  { id: 'sharp-detail', label: '细节强化', desc: '锐度更强，观感更锐利（可能略显生硬）', engine: 'resample', engineLabel: '插值放大（非 AI 超分）', kernel: 'lanczos3', sharpen: 1.4, blur: 0 },
];

/**
 * 单张处理的内存保护上限（不是画质上限）。
 * 用户可选目标最高 8K+（8192×4608，约 3800 万像素），单轮中间产物再多也不该超过这道线。
 * 超限时明确报错并给出数字，而不是悄悄把目标砍小 —— 那会让用户以为「我设的 8K 生效了」。
 * 数值来自 ai-plan.js（AI 决策与插值分支共用同一条线）。
 */
const MEMORY_GUARD_PIXELS = AI_GUARD_PIXELS;

/** 目标尺寸可行性检查：超内存保护线就带着具体数字报错 */
function assertTargetFeasible(w, h) {
  const px = Math.max(0, w) * Math.max(0, h);
  if (px > MEMORY_GUARD_PIXELS) {
    throw new Error(
      `目标 ${w}×${h}（约 ${(px / 1e6).toFixed(1)} 百万像素）超出单张处理上限 ` +
        `（约 ${(MEMORY_GUARD_PIXELS / 1e6).toFixed(0)} 百万像素，这是内存保护，不是画质限制），请调低目标分辨率`
    );
  }
}

/** 库记录对应的实际编码格式（mime 优先，缺了看扩展名） */
function formatOfRow(row) {
  const mime = String(row?.mime || '').toLowerCase();
  if (mime.startsWith('image/')) return mime.slice(6);
  return path.extname(String(row?.abs_path || '')).slice(1).toLowerCase() || 'jpeg';
}

/**
 * 增强前预检（不动图片、不解码）：告诉前端哪些图需要转格式才能装下目标尺寸。
 * - convert：目标超出原格式单边上限、但转 JPEG 后放得下的图；
 * - blocked：连 JPEG 都放不下（超过单张内存保护线）的图，直接带原因拦下。
 * 前端拿到 convert 非空时先弹确认框，用户同意后再以 allowConvert=true 重发任务。
 */
export function preflightEnhance(ids, modelId, standardKey) {
  const settings = getSettings();
  // 细节修复不改变分辨率，永远不需要转格式；线上服务的输出格式由对方决定，不在本地预检范围
  if (isDeblurModel(modelId) || String(modelId || '').startsWith('remote:')) {
    return { convert: [], blocked: [] };
  }
  const base = getStandardResolution(
    standardKey || settings.enhance?.standard || '2k',
    settings.enhance || {}
  );
  const convert = [];
  const blocked = [];
  for (const raw of ids || []) {
    const id = Number(raw) || 0;
    const row = getImage(id);
    const w = Number(row?.width) || 0;
    const h = Number(row?.height) || 0;
    if (!row || !w || !h) continue;
    // 档位按图片方向旋转后再算差值：竖图套横屏档位会被多放大一倍以上
    const target = orientTarget(base, w, h);
    const needed = Math.max(target.width / w, target.height / h);
    if (needed <= 1.001) continue;
    const outW = Math.round(w * needed);
    const outH = Math.round(h * needed);
    const px = outW * outH;
    if (px > MEMORY_GUARD_PIXELS) {
      blocked.push({
        id,
        reason: `目标 ${outW}×${outH}（约 ${(px / 1e6).toFixed(1)} 百万像素）超出单张处理上限，请调低目标分辨率`,
      });
      continue;
    }
    const from = formatOfRow(row);
    if (!formatFitError(from, outW, outH)) continue;
    const jpegErr = formatFitError('jpeg', outW, outH);
    if (jpegErr) blocked.push({ id, reason: jpegErr });
    else convert.push({ id, from, to: 'jpeg', outWidth: outW, outHeight: outH });
  }
  return { convert, blocked };
}

/**
 * 「已达标、未做任何改动」的统一返回：带上 noop 标记。
 * 以前这里直接返回 toDTO(row)，调用方分不清「真的放大了」和「什么都没做」，
 * 前端就会弹「已增强至 1920×1080」而画面毫无变化；批量任务还把它算成成功。
 * 标记只用于调用方判断，路由会剥掉，不进 ImageItem。
 */
function unchangedResult(row) {
  return { ...toDTO(row), noop: true };
}

// 标准档位与解析放在纯数据模块（见 enhance-standards.js），这里保持原有导出出口不变
export { ENHANCE_STANDARDS, getStandardResolution, getStandardTarget, standardScale, meetsStandard, orientTarget };

/** 低于标准的图片总数（长边/短边各自比较，竖图不再误判为已达标） */
export function countBelowStandard(standardKey) {
  const target = getStandardResolution(standardKey, getSettings().enhance || {});
  const long = Math.max(target.width, target.height);
  const short = Math.min(target.width, target.height);
  return db
    .prepare('SELECT COUNT(*) AS c FROM images WHERE MAX(width, height) < ? OR MIN(width, height) < ?')
    .get(long, short).c;
}

/** 低于标准的图片（自动收录），升序排列（最小的优先处理） */
export function listBelowStandard(standardKey, limit = 1200) {
  const target = getStandardResolution(standardKey, getSettings().enhance || {});
  const long = Math.max(target.width, target.height);
  const short = Math.min(target.width, target.height);
  const rows = db
    .prepare(
      'SELECT * FROM images WHERE MAX(width, height) < ? OR MIN(width, height) < ? ORDER BY width * height ASC LIMIT ?'
    )
    .all(long, short, limit);
  return rows.map(toDTO);
}

/**
 * 本地增强：按目标标准动态放大，锐化后写回原文件（与 rotateImage 一样覆盖原图）。
 * 其他软件打开即为增强后的效果；同步更新宽高 / 大小 / pHash / 缩略图。
 */
/** 画质增强（对外入口）：统一把底层报错翻译成可读提示 */
export async function enhanceImage(id, modelId, opts = {}) {
  const row = getImage(id);
  if (!row || !row.abs_path) throw new Error('图片不存在');
  try {
    return await enhanceImageInner(id, modelId, opts);
  } catch (err) {
    throw translateError(err, row.abs_path);
  }
}

/**
 * 把库记录与磁盘文件重新同步（文件被手动替换 / 修改后调用）：
 * 更新宽高、体积、pHash，重建深度特征与清晰度缓存，并删除过期缩略图。
 * @returns 是否发生过变化
 */
export async function resyncImageMeta(id) {
  const row = getImage(id);
  if (!row || !row.abs_path || !fs.existsSync(row.abs_path)) return false;
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const stat = fs.statSync(row.abs_path);
  const unchanged =
    meta.width === row.width && meta.height === row.height && stat.size === row.size_bytes;
  if (unchanged) return false;
  const phash = await computePHash(row.abs_path).catch(() => '');
  // fs_mtime 同步更新：列表 API 拿它当缩略图/原图 URL 的缓存版本号，
  // 不更新的话文件被替换后浏览器会一直用旧缓存
  db.prepare(
    'UPDATE images SET width = ?, height = ?, size_bytes = ?, phash = ?, fs_mtime = ? WHERE id = ?'
  ).run(meta.width || 0, meta.height || 0, stat.size, phash, Math.round(stat.mtimeMs / 1000), id);
  if (phash) indexPhash(id, phash);
  if (clip.clipReady()) clip.reembed(id, row.abs_path);
  instance.reembed(id, row.abs_path); // 实例级特征同步重建（以图搜图用）
  invalidateQuality(id);
  await removeThumbFiles(id, row.thumb);
  return true;
}

async function enhanceImageInner(id, modelId, opts = {}) {
  // 磁盘文件可能被手动替换过：先与库记录同步，否则会用旧尺寸误判「已达标」
  await resyncImageMeta(id);
  const row = getImage(id);
  if (!row || !row.abs_path) throw new Error('图片不存在');
  if (!fs.existsSync(row.abs_path)) throw new Error('本地文件不存在（可能已被移动或删除）');

  // 细节修复（锐化 / 去模糊）与目标分辨率无关：分辨率已经很够但画面发糊的图，
  // 再放大只会把模糊一起放大，这里保持原尺寸只把边缘找回来（不能走下面的「已达标」早退）
  if (isDeblurModel(modelId)) return enhanceImageDeblur(id, row, String(modelId), opts);

  const settings = getSettings();
  const baseTarget = getStandardResolution(
    opts.standard || settings.enhance?.standard || '2k',
    settings.enhance || {}
  );
  // 档位按这张图的横竖方向旋转：竖图的 2K 是 1440×2560，而不是 2560×1440
  const target = orientTarget(baseTarget, row.width, row.height);

  // 自动档：先识别内容类型与退化程度，再挑模型 + 定后处理参数。
  // 不在这里直接返回，而是把「解析后的模型 + 补细节参数」写回局部变量，
  // 让后面的 onnx / AI / 插值三条分支照常执行 —— 三条路都只需要同一个 finish。
  /** @type {ReturnType<typeof planEnhance>|null} */
  let autoPlan = null;
  let kind = 'other';
  let confidence = 0;
  /** @type {Record<string, any>} */
  let metrics;
  if (isAutoEnhance(modelId)) {
    autoPlan = await buildEnhancePlan(row);
    kind = String(autoPlan.kind || 'other');
    confidence = Number(autoPlan.confidence) || 0;
    metrics = autoPlan.metrics || {};
    modelId = autoPlan.model;
  } else {
    // 显式模型不做模型选择，但参数仍然必须按这张图的实测退化逐图调整
    try {
      const cached = cachedContent(id);
      if (cached?.kind) kind = cached.kind;
    } catch {
      /* 缓存读不到按通用照片处理 */
    }
    try {
      metrics = await measureDegradation(row.abs_path);
    } catch {
      metrics = {};
    }
    metrics = { ...metrics, bpp: bytesPerPixel(row.size_bytes, row.width, row.height) };
  }

  // 真·AI 超分走独立分支：内置 Real-ESRGAN / 社区 ESRGAN 模型 / Real-CUGAN / Transformer（Swin2SR）
  const isOnnx = String(modelId || '').startsWith('onnx:');
  const isAiUpscale =
    !isOnnx &&
    (isAiModel(modelId) ||
      isCommunityModel(modelId) ||
      String(modelId || '').startsWith('cugan:'));
  const styleModel = ENHANCE_MODELS.find((m) => m.id === modelId);
  const baseSharpen = styleModel ? Number(styleModel.sharpen) || 0 : 0;
  const adaptiveMode = isAiUpscale ? 'ai' : isOnnx ? 'transformer' : 'resample';

  // 放大链路自带清晰化：显式选模型时调用方不会给 finish，以前这里取的是固定值，
  // 于是「放大只放大、不变清晰」。现在每一张图都先在预览上搜索最合适的补细节参数，
  // 内容类型只作为候选先验，最终值由这张图的像素实测决定。
  let adaptiveTune = null;
  let finish = opts.finish;
  if (!finish) {
    adaptiveTune = await tuneAdaptiveFinish({
      input: row.abs_path,
      kind,
      metrics,
      mode: adaptiveMode,
      baseSharpen,
      signal: opts.signal,
    });
    finish = {
      sharpen: adaptiveTune.sharpen,
      clahe: adaptiveTune.clahe,
      denoise: adaptiveTune.denoise,
    };
  }

  const adjustReason = adaptiveTune?.adaptive
    ? adaptiveTune.reason
    : `${autoPlan?.reason || `手动选择模型 ${modelId}`}；按内容类型与实测退化调整参数`;
  const planBase = {
    kind,
    confidence,
    model: modelId,
    reason: adjustReason,
    detail: adaptiveTune?.score ?? autoPlan?.detail ?? 0,
    twoStage: Boolean(autoPlan?.twoStage),
    finish: { ...finish },
    adaptive: Boolean(adaptiveTune?.adaptive),
    metrics,
  };
  if (typeof opts.onPlan === 'function') opts.onPlan(planBase);
  if (isOnnx) {
    return enhanceImageTransformer(
      id,
      row,
      target,
      modelId,
      opts.onProgress,
      finish,
      !!opts.allowConvert,
      opts.signal,
      { kind, metrics, baseSharpen, planBase, onPlan: opts.onPlan }
    );
  }
  if (isAiUpscale) {
    return enhanceImageAi(id, row, target, modelId, opts.onProgress, finish, opts.signal, !!opts.allowConvert, {
      kind,
      metrics,
      baseSharpen,
      planBase,
      onPlan: opts.onPlan,
    });
  }

  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const format = meta.format || 'jpeg';
  const curW = meta.width || row.width;
  const curH = meta.height || row.height;

  // 未知 id 一律按「标准插值」处理：ENHANCE_MODELS[0] 是自动档，不能当插值模型用
  const model = ENHANCE_MODELS.find((m) => m.id === modelId) || ENHANCE_MODELS.find((m) => m.id === 'sharp-standard');
  // 放大到「刚好达到目标分辨率」所需的倍数。倍率完全由用户设定，不再被
  // 倍率上限或像素上限截断——只守内存保护线（超了带数字报错）
  const needed = Math.max(target.width / (curW || 1), target.height / (curH || 1));
  if (needed <= 1.001) return unchangedResult(row); // 已达标，无需增强（noop 让前端如实提示）

  const newW = Math.round(curW * needed);
  const newH = Math.round(curH * needed);
  assertTargetFeasible(newW, newH);
  // 原格式装不下目标尺寸时：未确认转换就报错（code=format_convert_needed），确认后改存 JPEG
  const outFormat = resolveOutputFormat(format, newW, newH, opts.allowConvert);
  const kernel = /** @type {keyof import('sharp').KernelEnum} */ (String(model.kernel || 'lanczos3'));
  /**
   * 高画质（4K/8K）分多轮小倍率渐进放大：单轮 lanczos 一次拉 4 倍会把边缘糊成一片，
   * 每轮只放 1.4~2 倍、锐化只在最后一轮做，既保留结构又不会累积光晕。
   */
  const highQuality = isHighQualityTarget(target.width, target.height);
  const stages = planUpscaleStages({
    curW,
    curH,
    targetW: target.width,
    targetH: target.height,
    maxPerPass: 2,
    minRounds: highQuality && needed > 1.2 ? 2 : 1,
    guardPixels: MEMORY_GUARD_PIXELS,
  });
  /** @type {string|Buffer} */
  let source = row.abs_path;
  /** @type {Buffer<ArrayBufferLike>} */
  let data = Buffer.alloc(0);
  /** @type {any} */
  let info = null;
  if (!stages.length) {
    // 理论上 needed>1.001 就会产出阶段；这里只是防御（例如尺寸异常）
    stages.push({ width: newW, height: newH, scale: needed });
  }
  for (let i = 0; i < stages.length; i += 1) {
    opts.signal?.throwIfAborted?.();
    const s = stages[i];
    const last = i === stages.length - 1;
    if (!last) {
      // 中间产物用无损 PNG，避免一轮 JPEG 压缩把下一轮的素材先弄脏
      const out = await sharp(source, { failOn: 'none' })
        .resize(s.width, s.height, { kernel })
        .png()
        .toBuffer({ resolveWithObject: true });
      data = out.data;
      info = out.info;
      source = data; // 下一轮直接吃上一轮的像素
      if (typeof opts.onProgress === 'function') {
        opts.onProgress(Math.min(0.95, ((i + 1) / stages.length) * 0.9), { indeterminate: false });
      }
      continue;
    }
    // 最后一轮：先只做放大（及模型风格模糊），再在这张「目标画质的真实像素」上逐图调参，
    // 这样 2K/4K/8K 不同目标尺寸、不同倍率带来的软硬差异都会被实测进参数里。
    let prePipe = sharp(source, { failOn: 'none' }).resize(s.width, s.height, { kernel });
    if (model.blur) prePipe = prePipe.blur(model.blur);
    const pre = await prePipe.png().toBuffer({ resolveWithObject: true });
    opts.signal?.throwIfAborted?.();
    let finalFinish = finish;
    try {
      const tuned = await tuneAdaptiveFinish({
        input: pre.data,
        kind,
        metrics,
        mode: 'resample',
        baseSharpen,
        preview: 'crop',
        signal: opts.signal,
      });
      finalFinish = tuned;
      if (typeof opts.onPlan === 'function') {
        opts.onPlan({
          ...planBase,
          model: modelId,
          finish: { sharpen: tuned.sharpen, clahe: tuned.clahe, denoise: tuned.denoise },
          adaptive: Boolean(tuned.adaptive),
          reason: tuned.adaptive
            ? `${tuned.reason}（基于放大后成片实测）`
            : planBase.reason,
        });
      }
    } catch (err) {
      if (err?.name === 'AbortError' || opts.signal?.aborted) throw err;
      console.warn('[enhance] 成片逐图调参失败，沿用原图参数：', err?.message || err);
    }
    const finalPipe = encode(
      withDetailFinish(sharp(pre.data, { failOn: 'none' }), {
        sharpen: Number(finalFinish?.sharpen) || 0,
        clahe: Number(finalFinish?.clahe) || 0,
        denoise: finalFinish?.denoise || '',
      }),
      outFormat
    );
    const out = await finalPipe.toBuffer({ resolveWithObject: true });
    data = out.data;
    info = out.info;
    if (typeof opts.onProgress === 'function') {
      opts.onProgress(0.95, { indeterminate: false });
    }
  }
  opts.signal?.throwIfAborted?.();
  return await writeEnhancedBuffer(id, row, data, info, outFormat);
}

/**
 * Transformer 系超分（Swin2SR）：重建更自然、伪影更少，但比 ESRGAN/CUGAN 慢一个量级。
 * 流程：Swin2SR 放大 → sharp 精确贴合到「刚好达到标准」→ 覆盖原文件。
 */
async function enhanceImageTransformer(
  id,
  row,
  target,
  modelId,
  onProgress,
  finish = {},
  allowConvert = false,
  signal,
  adaptiveCtx = null
) {
  signal?.throwIfAborted?.();
  const model = srModelOf(modelId);
  if (!model) throw new Error('未指定 Transformer 超分模型');
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const format = meta.format || 'jpeg';
  const curW = meta.width || row.width;
  const curH = meta.height || row.height;

  const needed = Math.max(target.width / (curW || 1), target.height / (curH || 1));
  if (needed <= 1.001) return unchangedResult(row);
  assertTargetFeasible(
    Math.round(curW * needed),
    Math.round(curH * needed)
  );
  // 装不下原格式：未确认转换就报错，确认后改存 JPEG
  const outFormat = resolveOutputFormat(
    format,
    Math.round(curW * needed),
    Math.round(curH * needed),
    allowConvert
  );

  const tmpOut = `${row.abs_path}.sr-out.png`;
  try {
    const { width, height } = await runSr({
      repo: model.repo,
      inputPath: row.abs_path,
      outputPath: tmpOut,
      onProgress,
      signal,
    });
    signal?.throwIfAborted?.();
    const f = Math.max(target.width / width, target.height / height);
    const finalW = Math.max(1, Math.round(width * f));
    const finalH = Math.max(1, Math.round(height * f));
    let resizedBuf = null;
    /** @type {string|Buffer} */
    let tunedInput = tmpOut;
    if (Math.abs(f - 1) > 0.01) {
      resizedBuf = await sharp(tmpOut, { failOn: 'none' })
        .resize(finalW, finalH, { kernel: 'lanczos3' })
        .png()
        .toBuffer();
      tunedInput = resizedBuf;
    }
    // 在真实超分产物（贴合目标尺寸之后）的 1:1 裁切上重调参数，取代原图先验
    let finalFinish = finish;
    if (adaptiveCtx) {
      try {
        const tuned = await tuneAdaptiveFinish({
          input: tunedInput,
          kind: adaptiveCtx.kind,
          metrics: adaptiveCtx.metrics,
          mode: 'transformer',
          baseSharpen: adaptiveCtx.baseSharpen,
          shrink: f < 1 ? 1 / f : 1,
          preview: 'crop',
          signal,
        });
        finalFinish = tuned;
        if (typeof adaptiveCtx.onPlan === 'function') {
          adaptiveCtx.onPlan({
            ...(adaptiveCtx.planBase || {}),
            model: modelId,
            finish: { sharpen: tuned.sharpen, clahe: tuned.clahe, denoise: tuned.denoise },
            adaptive: Boolean(tuned.adaptive),
            reason: tuned.adaptive
              ? `${tuned.reason}（基于 Transformer 超分产物实测）`
              : adaptiveCtx.planBase?.reason || '',
          });
        }
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        console.warn('[enhance] Transformer 产物逐图调参失败，沿用原图参数：', err?.message || err);
      }
    }
    signal?.throwIfAborted?.();
    let pipeline = sharp(resizedBuf || tmpOut, { failOn: 'none' });
    pipeline = withDetailFinish(pipeline, {
      sharpen: Number(finalFinish.sharpen) || 0,
      clahe: Number(finalFinish.clahe) || 0,
      denoise: finalFinish.denoise || '',
      // 超分倍率高于目标时会缩回去，缩小本身会把细节抹平，锐化要按比例补回来
      shrink: f < 1 ? 1 / f : 1,
    });
    const { data, info } = await encode(pipeline, outFormat).toBuffer({ resolveWithObject: true });
    signal?.throwIfAborted?.();
    return await writeEnhancedBuffer(id, row, data, info, outFormat);
  } finally {
    // 清理失败只记日志：掩盖掉真正的超分错误会让问题完全没法排查
    try {
      await removeFileRetry(tmpOut);
    } catch (err) {
      console.warn('[enhance] 清理临时文件失败：', err?.message || err);
    }
  }
}

/** 解析模型标识：esrgan:<社区模型名> / cugan:<模型名> / 内置 ai-realesrgan-* */
function parseAiModel(modelId) {
  if (isCommunityModel(modelId)) {
    const m = communityModelOf(modelId);
    return { engine: 'realesrgan', name: m.name, scalable: false, maxScale: m.scale };
  }
  if (String(modelId).startsWith('cugan:')) {
    const name = String(modelId).slice(6);
    // CUGAN 权重本身是 2×：要 4× 只能让它先 2× 再插值，等于白跑一次模型还更糊，
    // 所以上限锁 2，需要更大倍率时交给多轮规划
    return { engine: 'realcugan', name, scalable: false, maxScale: 2 };
  }
  const builtin = aiModelOf(modelId);
  return { engine: 'realesrgan', name: builtin.name, scalable: builtin.scalable, maxScale: builtin.maxScale || 4 };
}

/** 自动档的模型标识（空 / auto 也算自动：新用户不该被默认插值糊弄） */
export function isAutoEnhance(modelId) {
  const id = String(modelId || '').trim();
  return !id || id === 'auto' || id === 'ai-auto';
}

/** 细节修复（锐化 / 去模糊）模型：不做放大，只恢复边缘 */
export function isDeblurModel(modelId) {
  return deblur.isDeblurModelId(modelId);
}

/**
 * 细节修复入口：保持原分辨率，只把被模糊抹掉的边缘找回来。
 * - deblur:auto → 自动挑 AI 模型（已下载时）并做翻转 TTA；未装 AI 走高质量反卷积
 * - deblur:nafnet / restormer → 指定 AI 分块推理
 * - deblur-detail / deblur-tv → 高质量 Richardson–Lucy（盲选 PSF、迭代 18~32 次）
 */
function repairPlanText(p) {
  if (!p) return '';
  const algo = p.algorithm || p.params?.algorithm || '';
  if (p.params) {
    const q = p.params;
    if (q.sigma != null && q.amount != null && q.sigmaSmall == null) {
      return `USM σ${q.sigma} 量${q.amount} 限幅${q.clamp}`;
    }
    if (q.amount != null && q.sigmaSmall != null) {
      return `多尺度 量${q.amount} 细σ${q.sigmaSmall}/粗σ${q.sigmaBig} 限幅${q.clamp}`;
    }
    if (algo === 'usm' || q.clamp != null) {
      return `锐化 量${q.amount ?? '-'} 限幅${q.clamp ?? '-'}`;
    }
  }
  const bits = [];
  if (p.sigma != null) bits.push(`σ${p.sigma}`);
  if (p.iterations != null) bits.push(`×${p.iterations}`);
  if (p.strength != null) bits.push(`强度${p.strength}`);
  if (p.tv) bits.push(`TV${p.tv}`);
  if (p.refine) bits.push(`二次精修×${p.refine.iterations}(混${p.refine.mix})`);
  if (p.polish) bits.push(`细节${p.polish.amount}/限幅${p.polish.clamp}`);
  if (p.score != null) bits.push(`评分${p.score}`);
  return bits.join(' ');
}

async function enhanceImageDeblur(id, row, modelId, opts = {}) {
  const signal = opts.signal;
  signal?.throwIfAborted?.();
  opts.onProgress?.(0, { indeterminate: true });
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  signal?.throwIfAborted?.();
  const format = meta.format || 'jpeg';
  // 内容类型只影响参数（文档收着做、人像偏保守），缓存里有就直接用，没有按通用处理
  let kind = 'other';
  try {
    const cached = cachedContent(id);
    if (cached?.kind) kind = cached.kind;
  } catch {
    /* 缓存读取失败按通用处理 */
  }
  let preMetrics;
  try {
    preMetrics = await measureDegradation(row.abs_path);
  } catch {
    preMetrics = {};
  }
  signal?.throwIfAborted?.();
  const emitLocal = (usedModel, plan) => {
    try {
      if (typeof opts.onPlan !== 'function') return;
      const text = repairPlanText(plan);
      opts.onPlan({
        kind: 'repair',
        model: usedModel,
        adaptive: Boolean(plan?.adaptive),
        finish: null,
        repair: text,
        detail: 0,
        reason: plan?.adaptive
          ? `逐图实测自适应调参：${text}`
          : `按内容类型与退化度量调参：${text}`,
      });
    } catch {
      /* 计划回传失败不影响增强 */
    }
  };

  // 自动档：先决定「用哪个 AI」，没有 AI 就用高质量本地反卷积。
  if (modelId === deblur.DEBLUR_AUTO) {
    const pick = deblur.chooseDeblurModel(kind, preMetrics, {
      nafnet: deblur.aiDeblurDownloaded('deblur:nafnet'),
      restormer: deblur.aiDeblurDownloaded('deblur:restormer'),
    });
    if (pick) {
      const r = await deblur.aiDeblurBuffer(pick, row.abs_path, {
        onProgress: opts.onProgress,
        format,
        tta: 2,
        signal,
        kind,
        metrics: preMetrics,
        onPlan: opts.onPlan,
      });
      signal?.throwIfAborted?.();
      return writeEnhancedBuffer(id, row, r.data, { width: r.width, height: r.height });
    }
    const r = await deblur.deblurBuffer(row.abs_path, {
      width: meta.width,
      height: meta.height,
      format,
      kind,
      metrics: preMetrics,
      algorithm: 'deblur-detail',
      quality: 'high',
      onProgress: opts.onProgress,
      signal,
      onPlan: (p) => emitLocal('deblur-detail', p),
    });
    signal?.throwIfAborted?.();
    return writeEnhancedBuffer(id, row, r.data, r.info);
  }

  if (deblur.isAiDeblurModel(modelId)) {
    const r = await deblur.aiDeblurBuffer(modelId, row.abs_path, {
      onProgress: opts.onProgress,
      format,
      tta: 2,
      signal,
      kind,
      metrics: preMetrics,
      onPlan: opts.onPlan,
    });
    signal?.throwIfAborted?.();
    return writeEnhancedBuffer(id, row, r.data, { width: r.width, height: r.height });
  }

  const r = await deblur.deblurBuffer(row.abs_path, {
    width: meta.width,
    height: meta.height,
    format,
    kind,
    metrics: preMetrics,
    algorithm: modelId,
    // 本地档一律质量优先：逐图预览搜索 + 高迭代 + 可选中途取消
    quality: 'high',
    onProgress: opts.onProgress,
    signal,
    onPlan: (p) => emitLocal(modelId, p),
  });
  signal?.throwIfAborted?.();
  return writeEnhancedBuffer(id, row, r.data, r.info);
}

/** 本机可用的超分资源（供自动档做模型选择；探测失败一律当「没有」） */
export function installedUpscaleModels() {
  let aiRuntime;
  try {
    const st = aiStatus();
    aiRuntime = Boolean(st.installed) && st.usable !== false;
  } catch {
    aiRuntime = false;
  }
  let onnx;
  try {
    onnx = srStatus().models.filter((m) => m.downloaded).map((m) => m.id);
  } catch {
    onnx = [];
  }
  let community;
  try {
    community = listCommunityModels().filter((m) => m.installed).map((m) => m.id);
  } catch {
    community = [];
  }
  return { aiRuntime, cugan: cuganInstalled(), community, onnx };
}

/**
 * 自动方案：内容类型（CLIP 双视图 + 人脸先验）+ 退化度量 → 模型 + 后处理。
 * 任何一步失败都只降级、不抛错：识别不出来就当 other，度量失败就按干净图处理。
 */
export async function buildEnhancePlan(row) {
  let kind = 'other';
  let confidence = 0;
  try {
    const c = await classifyImage({ imageId: row.id, absPath: row.abs_path });
    kind = c.kind || 'other';
    confidence = Number(c.confidence) || 0;
  } catch (err) {
    console.warn('[enhance] 内容识别失败，按通用方案处理：', err?.message || err);
  }
  /** @type {Record<string, any>} */
  let metrics = {};
  try {
    metrics = await measureDegradation(row.abs_path);
  } catch (err) {
    console.warn('[enhance] 退化度量失败，按干净图处理：', err?.message || err);
  }
  metrics.bpp = bytesPerPixel(row.size_bytes, row.width, row.height);
  return { ...planEnhance({ kind, confidence, metrics, installed: installedUpscaleModels() }), metrics };
}

/**
 * 单次超分：返回临时产物路径。denoise / conservative 只有 Real-CUGAN 引擎才用。
 *
 * **固定 4× 的模型一律只跑原生 4×**：ncnn 在 `-s≠4` 时会先按倍率预缩放、再分块处理，
 * 块与块的采样原点不同，拼回去就是错位色块（实测 `-s2` 的块边界列差是内部列的 5 倍，
 * 肉眼直接看到方块）。以前只关掉了 `-t`，但工具内部仍会自动分块，所以 4K+ 增强出的图是坏的。
 * 现在由 sharp 在整图上做缩放，块间不会错位。
 *
 * @param {{engine?:string, name?:string, scale?:number, denoise?:number, conservative?:boolean, scalable?:boolean}} spec
 */
async function runOneStage({ engine, name, scale, denoise, conservative, scalable }, inputPath, curW, curH, onProgress, tag = '', signal) {
  signal?.throwIfAborted();
  // tag 区分「第几轮」：多轮超分时若同名，后一轮会覆盖正在读的上一轮产物
  const tmpOut = `${inputPath}.stage-${engine}${tag}.png`;
  const outW = Math.max(1, Math.round((curW || 1) * scale));
  const outH = Math.max(1, Math.round((curH || 1) * scale));

  if (needsNative4x({ engine, scalable, scale })) {
    const inPixels = (curW || 1) * (curH || 1);
    const tile = aiPassTiling({ engine, scale: 4, pixels: inPixels });
    const big = `${inputPath}.stage-${engine}${tag}-x4.png`;
    if (inPixels * 16 <= MEMORY_GUARD_PIXELS) {
      // 常规路径：整图跑原生 4×，再缩回本轮规划尺寸
      try {
        await runUpscale({ inputPath, outputPath: big, modelName: name, scale: 4, tile, onProgress, engine, signal });
        await sharp(big, { failOn: 'none' })
          .resize(outW, outH, { kernel: 'lanczos3' })
          .png()
          .toFile(tmpOut);
      } finally {
        await removeFileRetry(big).catch(() => {});
      }
      return tmpOut;
    }
    // 4× 产物本身就会超内存保护线：先把输入缩到 scale/4 再跑原生 4×，
    // 与工具内部行为一致，但整图统一采样，不会块间错位
    const pre = `${inputPath}.stage-${engine}${tag}-pre.png`;
    try {
      await sharp(inputPath, { failOn: 'none' })
        .resize(Math.max(1, Math.round(outW / 4)), Math.max(1, Math.round(outH / 4)), { kernel: 'lanczos3' })
        .png()
        .toFile(pre);
      await runUpscale({
        inputPath: pre,
        outputPath: tmpOut,
        modelName: name,
        scale: 4,
        tile: aiPassTiling({ engine, scale: 4, pixels: (outW * outH) / 16 }),
        onProgress,
        engine,
        signal,
      });
    } finally {
      await removeFileRetry(pre).catch(() => {});
    }
    return tmpOut;
  }

  const tile = aiPassTiling({ engine, scale, pixels: (curW || 0) * (curH || 0) });
  try {
    await runUpscale({ inputPath, outputPath: tmpOut, modelName: name, scale, tile, onProgress, engine, denoise, conservative, signal });
    return tmpOut;
  } catch (err) {
    if (signal?.aborted) throw err;
    // 不分块在弱显卡上可能撑不住：退回「原生 4× + 分块」再把结果缩回本轮规划尺寸。
    // 4× 分块是实测唯一可靠的组合；宁可多算一轮，也不能把错位方块写回原图。
    if (tile || scale === 4 || engine !== 'realesrgan') throw err;
    console.warn(`[enhance] ${scale}× 不分块失败，改用 4× + 分块重试：`, err?.message || err);
    const big = `${inputPath}.stage-${engine}${tag}-x4.png`;
    const fit = `${inputPath}.stage-${engine}${tag}-fit.png`;
    try {
      await runUpscale({ inputPath, outputPath: big, modelName: name, scale: 4, tile: 256, onProgress, engine, signal });
      await sharp(big, { failOn: 'none' })
        .resize(outW, outH, {
          kernel: 'lanczos3',
        })
        .png()
        .toFile(fit);
    } finally {
      await removeFileRetry(big).catch(() => {});
      await removeFileRetry(tmpOut).catch(() => {});
    }
    return fit;
  }
}

/**
 * AI 超分增强：
 * - 噪点重 / 压缩狠的图（bpp < 0.3）且已装 Real-CUGAN → 两级流程：
 *   ① Real-CUGAN 2× 降噪（保守修复，先把 JPEG 噪点压掉）
 *   ② 主模型（默认 NMKD-Siax 200k）补到「刚好达到标准」
 * - 其余图单级：主模型放大 → sharp 精确贴合到标准 → 覆盖原文件
 */
async function enhanceImageAi(
  id,
  row,
  target,
  modelId,
  onProgress,
  finish = {},
  signal,
  allowConvert = false,
  adaptiveCtx = null
) {
  const spec = parseAiModel(modelId);
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const format = meta.format || 'jpeg';
  const curW = meta.width || row.width;
  const curH = meta.height || row.height;

  // 决策全部来自纯函数 planAiPipeline（见 ai-plan.js）：这里只按计划做 IO。
  // 以前「降噪 / 分块 / 多轮 / 缩回」的判断各自引用不同中间变量散在这个函数里，
  // 改一处要重推整条链路，也没法单测。
  const cuganModels = cuganInstalled() ? listCuganModels() : [];
  const srcMetrics = adaptiveCtx?.metrics || {};
  const plan = planAiPipeline({
    curW,
    curH,
    targetW: target.width,
    targetH: target.height,
    hasAlpha: !!meta.hasAlpha,
    bpp: bytesPerPixel(row.size_bytes, curW, curH),
    noise: Number.isFinite(Number(srcMetrics.noise)) && srcMetrics.noise !== undefined ? Number(srcMetrics.noise) : undefined,
    block: Number.isFinite(Number(srcMetrics.block)) && srcMetrics.block !== undefined ? Number(srcMetrics.block) : undefined,
    flat: Number.isFinite(Number(srcMetrics.flat)) && srcMetrics.flat !== undefined ? Number(srcMetrics.flat) : undefined,
    denoiseHint: finish.denoise || '',
    cuganAvailable: cuganModels.length > 0,
    spec,
    guardPixels: MEMORY_GUARD_PIXELS,
  });
  if (plan.noop) return unchangedResult(row);
  // 超内存保护线时带着具体数字报错（plan.outW/outH 就是写回后的最终尺寸）
  assertTargetFeasible(plan.outW, plan.outH);
  // 原格式装不下目标尺寸（如 WebP 单边 16383px）：未确认转换就报错，确认后改存 JPEG，
  // 别等 AI 跑完几分钟再在编码阶段才失败
  const outFormat = resolveOutputFormat(format, plan.outW, plan.outH, allowConvert);

  const tmps = [];
  try {
    let inputPath = row.abs_path;
    let stageW = curW;
    let stageH = curH;

    // plan.preDenoise 已经排除「2× 中间产物超保护线」的大图：
    // 降噪后的中间产物既超内存又要多算一遍再缩回目标，交给主模型分块更划算
    if (plan.preDenoise) {
      // models-se 是唯一带 denoise1/2/3 全套 2× 权重的目录（pro 只有 denoise3x、nose 没有降噪）
      const twoX = cuganModels.find((m) => m === 'models-se') || cuganModels[0];
      const denoised = await runOneStage(
        { engine: 'realcugan', name: twoX, scale: 2, denoise: plan.denoiseLevel, conservative: true },
        inputPath,
        stageW,
        stageH,
        onProgress,
        '',
        signal
      );
      tmps.push(denoised);
      const dm = await sharp(denoised, { failOn: 'none' }).metadata();
      inputPath = denoised;
      stageW = dm.width || stageW * 2;
      stageH = dm.height || stageH * 2;
    }

    /**
     * 多轮小倍率渐进放大：一次跑 4× 再让 sharp 硬拉到 8K，等于把一半像素交给插值。
     * 但**不能强行凑两轮**：AI 只接受整数倍率，为了凑轮数会把 2.16× 跑成 4× 再缩回 0.54，
     * 多算一遍还先把细节缩没了（实测 2004×1000 → 4K：两轮 2× 再缩小 lapVar 142.7，
     * 一轮 3× 后小幅贴合 lapVar 240.0）。所以轮数交给规划器按「单轮不超过 4×」自然拆。
     */
    let tiledShrink = 1;
    /** @type {Buffer|null} */
    let tiledData = null;
    if (plan.tiled) {
      const t = await tiledUpscale({
        inputPath,
        tmpBasePath: `${row.abs_path}.stage-tile`,
        spec,
        width: stageW,
        height: stageH,
        targetW: target.width,
        targetH: target.height,
        onProgress,
        signal,
      });
      if (t) {
        tiledData = t.data;
        stageW = t.width;
        stageH = t.height;
        // 每块按模型原生倍率算完再缩到目标倍率：缩小会抹平细节，锐化按比例补回来
        tiledShrink = t.modelScale / Math.max(0.01, t.scale);
        console.log(`[enhance] id=${id} 分块超分：${t.tiles} 块 → ${t.width}×${t.height}`);
      } else if (!plan.stages.length) {
        // 分块失败才退回插值：这条日志是「为什么这张图看起来没变清晰」的唯一线索
        console.warn(`[enhance] id=${id} 分块超分不可用，整图退回插值放大（画质提升有限）`);
      }
    }

    /** 模型最后一次的原生产物宽度（固定 4× 模型内部会先出 4× 再缩到本轮倍率） */
    let modelOutW = 0;

    for (let i = 0; !tiledData && i < plan.stages.length; i += 1) {
      signal?.throwIfAborted();
      const s = plan.stages[i];
      modelOutW = Math.round(stageW * (needsNative4x({ engine: spec.engine, scalable: spec.scalable, scale: s.scale }) ? 4 : s.scale));
      const upscaled = await runOneStage(
        { engine: spec.engine, name: spec.name, scale: s.scale, scalable: spec.scalable },
        inputPath,
        stageW,
        stageH,
        onProgress,
        `-r${i}`,
        signal
      );
      tmps.push(upscaled);
      const upMeta = await sharp(upscaled, { failOn: 'none' }).metadata();
      inputPath = upscaled;
      stageW = upMeta.width || stageW * s.scale;
      stageH = upMeta.height || stageH * s.scale;
    }

    // 精确贴合到标准（尺寸与缩小补偿都由纯函数给出，见 ai-plan.js 的 planFinalFit）
    const fit = planFinalFit({
      stageW,
      stageH,
      targetW: target.width,
      targetH: target.height,
      modelOutW,
      tiled: Boolean(tiledData),
      tiledShrink,
    });
    // 超分模型会改变高频特征（磨平/重建纹理），所以参数要在真实超分产物上再调一次，
    // 而不是沿用超分前对原图的判断。分块产物是 raw RGB，直接传内存给预览。
    let finalFinish = finish;
    if (adaptiveCtx) {
      const tuned = await tuneAdaptiveFinish({
        input: tiledData ? { raw: tiledData, width: stageW, height: stageH } : inputPath,
        kind: adaptiveCtx.kind,
        metrics: srcMetrics,
        mode: 'ai',
        baseSharpen: adaptiveCtx.baseSharpen,
        shrink: fit.shrink,
        preview: 'crop',
        signal,
      });
      if (tuned.adaptive) finalFinish = tuned;
      if (typeof adaptiveCtx.onPlan === 'function') {
        adaptiveCtx.onPlan({
          ...(adaptiveCtx.planBase || {}),
          model: modelId,
          finish: { sharpen: tuned.sharpen, clahe: tuned.clahe, denoise: tuned.denoise },
          adaptive: Boolean(tuned.adaptive),
          reason: tuned.adaptive
            ? `${tuned.reason}（基于超分产物实测）`
            : adaptiveCtx.planBase?.reason || '',
        });
      }
    }

    let pipeline = tiledData
      ? sharp(tiledData, { raw: { width: stageW, height: stageH, channels: 3 } })
      : sharp(inputPath, { failOn: 'none' });
    if (!tiledData && Math.abs(fit.f - 1) > 0.01) {
      pipeline = pipeline.resize(fit.finalW, fit.finalH, {
        kernel: 'lanczos3',
      });
    }
    // 超分只把像素变多；细节与锐度在这里补（降噪已经在前面做过就不再重复）
    pipeline = withDetailFinish(pipeline, {
      sharpen: Number(finalFinish.sharpen) || 0,
      clahe: Number(finalFinish.clahe) || 0,
      denoise: finalFinish.adaptive ? finalFinish.denoise || '' : plan.finishDenoise || finalFinish.denoise || '',
      // 缩小会抹平细节，锐化按「模型原生产物 → 最终图」的真实缩小比例补回来。
      shrink: fit.shrink,
    });

    const { data, info } = await encode(pipeline, outFormat).toBuffer({ resolveWithObject: true });
    return await writeEnhancedBuffer(id, row, data, info, outFormat);
  } finally {
    for (const t of tmps) {
      try {
        await removeFileRetry(t);
      } catch (err) {
        console.warn('[enhance] 清理临时文件失败：', err?.message || err);
      }
    }
  }
}

/** 转格式写回时的新文件名：同目录、只换扩展名；重名就加序号，绝不覆盖别的文件 */function uniqueConvertedPath(p, ext) {
  const parsed = path.parse(p);
  const base = path.join(parsed.dir, parsed.name);
  let candidate = `${base}.${ext}`;
  let i = 1;
  while (fs.existsSync(candidate)) candidate = `${base}-${i++}.${ext}`;
  return candidate;
}

/**
 * 把 Buffer 写回原文件，复用增强后的元数据更新逻辑。
 * toFormat 与原格式不同时（WebP → JPEG）：写到新扩展名，同步 abs_path / mime，最后删旧文件。
 */
async function writeEnhancedBuffer(id, row, data, info, toFormat = '') {
  // 切库校验：解码 + 增强可能耗时数秒，db 已指向新库时按 id UPDATE 会改到同号的另一张图
  const gen = getLibraryGeneration();
  const oldPath = row.abs_path;
  const fromFormat = formatOfRow(row);
  const convert = !!toFormat && String(toFormat).toLowerCase() !== fromFormat;
  if (convert) {
    // 旧备份是旧格式的字节，撤销会把 WebP 写回 .jpg（内容与扩展名不符会坏图），转换前清历史
    clearEditHistory(id);
  } else {
    // 覆盖前留原件，支持撤销（增强同样不可逆）
    await pushEditBackup(row, 'enhance');
  }
  if (gen !== getLibraryGeneration()) throw new Error('资源库已切换，本次增强已中止（原图未被修改）');
  const outPath = convert ? uniqueConvertedPath(oldPath, toFormat) : oldPath;
  await writeFileAtomic(outPath, data);
  const newHash = await computePHash(data).catch(() => '');
  if (gen !== getLibraryGeneration()) {
    throw new Error('资源库已切换：原图已写回，但元数据未更新（重新扫描该库即可修复）');
  }
  let mtime = Number(row.fs_mtime || 0) + 1;
  try {
    mtime = Math.max(Math.round(fs.statSync(outPath).mtimeMs / 1000), mtime);
  } catch {
    /* 用递增兜底 */
  }
  const hash = md5Buffer(data);
  // md5 随内容更新（importer 外部改名/移动的重定位要校验它）
  if (convert) {
    db.prepare(
      'UPDATE images SET width = ?, height = ?, size_bytes = ?, phash = ?, fs_mtime = ?, md5 = ?, abs_path = ?, mime = ? WHERE id = ?'
    ).run(info.width, info.height, data.length, newHash, mtime, hash, outPath, `image/${toFormat}`, id);
  } else {
    db.prepare(
      'UPDATE images SET width = ?, height = ?, size_bytes = ?, phash = ?, fs_mtime = ?, md5 = ? WHERE id = ?'
    ).run(info.width, info.height, data.length, newHash, mtime, hash, id);
  }
  if (newHash) indexPhash(id, newHash);
  if (clip.clipReady()) clip.reembed(id, outPath); // 内容已改变，重建深度特征
  instance.reembed(id, outPath); // 实例级特征同步重建
  invalidateQuality(id); // 清晰度缓存同步失效，下次分组时重算
  await removeThumbFiles(id, row.thumb);
  // 非破坏派生图按旧原图渲染，物理写回后作废
  try {
    nd.removeDerived(id);
  } catch {
    /* 清不掉不影响本次写回 */
  }
  if (convert) {
    // 记录已指向新文件，旧格式文件删掉；删不掉只是多一个孤儿文件，不影响使用
    try {
      await fs.promises.rm(oldPath, { force: true });
    } catch (err) {
      console.warn('[enhance] 旧格式文件删除失败：', err?.message || err);
    }
  }
  return toDTO(getImage(id));
}

/** 按 "a.b.c" 路径取嵌套字段 */
function getByPath(obj, p) {
  return String(p)
    .split('.')
    .filter(Boolean)
    .reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
}

/**
 * 手工拼 multipart 表单体。
 * 不用 FormData：Electron 的 net.fetch 走 Chromium 实现，与 Node 的 FormData/File 不互通。
 */
function buildMultipart(parts, file) {
  const boundary = `----TuKuEnhance${crypto.randomBytes(12).toString('hex')}`;
  const chunks = [];
  for (const p of parts) {
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.key}"\r\n\r\n${p.value}\r\n`, 'utf8')
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\n` +
        `Content-Type: ${file.mime}\r\n\r\n`,
      'utf8'
    )
  );
  chunks.push(file.buffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

/**
 * 调用线上增强服务：上传 → （可选）取回结果地址 → 下载结果。
 * 走 httpFetch（桌面端用 Electron 网络栈，自动跟随应用内代理设置）。
 */
/**
 * @param {any} service
 * @param {Buffer} buf
 * @param {string} mime
 * @param {{signal?:AbortSignal}} [opts]
 */
async function callRemoteService(service, buf, mime, opts = {}) {
  const { signal } = opts;
  if (!service?.uploadUrl) throw new Error('未配置上传地址');
  signal?.throwIfAborted?.();

  /** @type {Record<string,string>} */
  const headers = {};
  if (service.apiKey) headers.Authorization = `Bearer ${service.apiKey}`;
  for (const h of service.headers || []) {
    if (h && h.key) headers[h.key] = h.value;
  }

  const method = service.method || 'POST';
  let body;
  if (service.bodyMode === 'binary') {
    headers['Content-Type'] = mime;
    body = /** @type {any} */ (buf);
  } else {
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    const mp = buildMultipart(service.params || [], {
      field: service.fileField || 'file',
      filename: `image.${ext}`, // 固定 ASCII 文件名，避免中文名在部分服务端出问题
      mime,
      buffer: buf,
    });
    headers['Content-Type'] = mp.contentType;
    body = /** @type {any} */ (mp.body);
  }

  // 线上增强服务常是用户自建的（本机 / 局域网），这条通道显式允许私网地址；
  // 其余出站请求仍然默认拒绝，避免把「用户可控 URL」变成内网探测器。
  const up = await httpFetch(service.uploadUrl, { method, headers, body, signal }, { allowPrivate: true });
  signal?.throwIfAborted?.();
  const status = up.status;
  if (!up.ok) {
    const text = await up.text().catch(() => '');
    throw new Error(`上传失败（HTTP ${status}）：${text.slice(0, 240)}`);
  }

  let resultBuf;
  if ((service.resultType || 'json') === 'direct') {
    resultBuf = Buffer.from(await up.arrayBuffer());
  } else {
    const text = await up.text().catch(() => '');
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`服务未返回 JSON：${text.slice(0, 240)}`);
    }
    const url = service.resultUrlPath
      ? getByPath(json, service.resultUrlPath)
      : json.url || json.result || json.output || json.output_url;
    if (!url) throw new Error(`未找到结果地址（可在服务配置里指定字段路径）：${text.slice(0, 240)}`);
    const dl = await httpFetch(
      String(url),
      { headers: service.apiKey ? { Authorization: `Bearer ${service.apiKey}` } : {}, signal },
      { allowPrivate: true }
    );
    if (!dl.ok) throw new Error(`下载结果失败（HTTP ${dl.status}）`);
    resultBuf = Buffer.from(await dl.arrayBuffer());
    signal?.throwIfAborted?.();
  }

  if (!resultBuf?.length) throw new Error('服务返回内容为空');
  const info = await sharp(resultBuf, { failOn: 'none' }).metadata().catch(() => null);
  if (!info?.width) throw new Error(`返回内容不是可识别的图片（${resultBuf.length} 字节）`);
  return { resultBuf, info };
}

/**
 * 线上增强：软件负责「上传图片 → 设置参数 → 下载结果 → 覆盖原文件」全流程。
 * service 配置见 web 端「设置 → 画质增强 → 线上增强服务」。
 */
/** @param {{signal?:AbortSignal, onProgress?:(p:number,info?:any)=>void, onPlan?:(plan:any)=>void}} [opts] */
export async function enhanceImageRemote(id, service, opts = {}) {
  const row = getImage(id);
  if (!row || !row.abs_path) throw new Error('图片不存在');
  try {
    return await enhanceImageRemoteInner(id, service, opts);
  } catch (err) {
    throw translateError(err, row.abs_path);
  }
}

/** @param {{signal?:AbortSignal, onProgress?:(p:number,info?:any)=>void, onPlan?:(plan:any)=>void}} [opts] */
async function enhanceImageRemoteInner(id, service, opts = {}) {
  const signal = opts.signal;
  signal?.throwIfAborted?.();
  const row = getImage(id);
  if (!row || !row.abs_path) throw new Error('图片不存在');
  if (!fs.existsSync(row.abs_path)) throw new Error('本地文件不存在（可能已被移动或删除）');

  opts.onProgress?.(0.05, { phase: 'upload' });
  const buf = await fsp.readFile(row.abs_path);
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const mime = meta.format === 'png' ? 'image/png' : meta.format === 'webp' ? 'image/webp' : 'image/jpeg';

  const { resultBuf, info } = await callRemoteService(service, buf, mime, { signal });
  signal?.throwIfAborted?.();
  opts.onProgress?.(0.75, { phase: 'tune' });
  // 线上服务返回后同样做一次本地逐图自适应收尾（真实产物 1:1 裁切实测），
  // 覆盖「无论选什么模型」——即使模型在云端，最终补细节参数也按这张图决定。
  let finalBuf = resultBuf;
  try {
    let kind = 'other';
    try {
      const cached = cachedContent(id);
      if (cached?.kind) kind = cached.kind;
    } catch {
      /* 按通用处理 */
    }
    const tuned = await tuneAdaptiveFinish({
      input: finalBuf,
      kind,
      metrics: {},
      mode: 'resample',
      preview: 'crop',
      signal,
    });
    if (tuned && Number.isFinite(Number(tuned.sharpen))) {
      const outFormat = info.format || meta.format || 'jpeg';
      finalBuf = await encode(
        withDetailFinish(sharp(finalBuf, { failOn: 'none' }), {
          sharpen: Number(tuned.sharpen) || 0,
          clahe: Number(tuned.clahe) || 0,
          denoise: tuned.denoise || '',
        }),
        outFormat
      ).toBuffer();
      opts.onPlan?.({
        kind: 'resample',
        model: `remote:${service.id || ''}`,
        adaptive: Boolean(tuned.adaptive),
        finish: { sharpen: tuned.sharpen, clahe: tuned.clahe, denoise: tuned.denoise },
        reason: tuned.adaptive ? `${tuned.reason}（基于线上服务产物实测）` : '',
      });
    }
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) throw err;
    console.warn('[enhance] 线上增强结果自适应收尾失败，保留服务原图：', err?.message || err);
  }
  signal?.throwIfAborted?.();
  opts.onProgress?.(0.95, { phase: 'write' });
  // 写入统一交给 writeEnhancedBuffer（避免重复写同一文件、加大被占用概率）
  return writeEnhancedBuffer(id, row, finalBuf, {
    width: info.width || row.width,
    height: info.height || row.height,
  });
}

/** 连通性测试：用一张合成小图走完整流程，返回耗时与返回体摘要（不触碰任何真实图片） */
export async function testRemoteService(service) {
  const buf = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 120, g: 60, b: 160 } },
  })
    .jpeg({ quality: 85 })
    .toBuffer();
  const t0 = Date.now();
  try {
    const { resultBuf, info } = await callRemoteService(service, buf, 'image/jpeg');
    return {
      ok: true,
      elapsed: Date.now() - t0,
      bytes: resultBuf.length,
      width: info.width,
      height: info.height,
      message: `成功：返回 ${info.width}×${info.height}（${Math.round(resultBuf.length / 1024)} KB）`,
    };
  } catch (err) {
    return { ok: false, elapsed: Date.now() - t0, message: String(err.message || err) };
  }
}
