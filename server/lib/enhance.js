﻿// @ts-check
// 画质增强：内置模型清单、标准档位判定、本地/AI 超分调用、线上增强服务与连通性测试（从 library.js 拆出）
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { db, getLibraryGeneration, getSettings } from '../db.js';
import { md5Buffer } from './hash.js';
import * as nd from './nondestructive.js';
import { httpFetch } from '../http.js';
import { invalidateQuality } from '../quality.js';
import { removeThumbFiles } from '../thumbs.js';
import { pushEditBackup } from './undo.js';
import { aiModelOf, communityModelOf, cuganInstalled, isAiModel, isCommunityModel, listCuganModels, listCommunityModels, runUpscale, aiStatus } from '../ai-upscale.js';
import { runSr, srModelOf, srStatus } from '../sr-deep.js';
import { computePHash } from '../phash.js';
import { aiPassTiling, isHighQualityTarget, planUpscaleStages } from './upscale-plan.js';
import { ENHANCE_STANDARDS, getStandardResolution } from './enhance-standards.js';
import { classifyImage, cachedContent } from './content-detect.js';
import * as deblur from './deblur.js';
import { measureDegradation, bytesPerPixel } from './degrade.js';
import { planEnhance } from './enhance-plan.js';
import { withDetailFinish, encode } from './detail-finish.js';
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
 */
const MEMORY_GUARD_PIXELS = 180_000_000;

/** 单张图最多连跑几轮 AI 超分（2×2×2×2 = 16 倍）；再多只是拿算力换噪点 */
const MAX_AI_ROUNDS = 5;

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
export { ENHANCE_STANDARDS, getStandardResolution };

/** 低于标准的图片总数 */
export function countBelowStandard(standardKey) {
  const target = getStandardResolution(standardKey, getSettings().enhance || {});
  return db.prepare('SELECT COUNT(*) AS c FROM images WHERE width < ? OR height < ?').get(target.width, target.height).c;
}

/** 低于标准的图片（自动收录），升序排列（最小的优先处理） */
export function listBelowStandard(standardKey, limit = 1200) {
  const target = getStandardResolution(standardKey, getSettings().enhance || {});
  const rows = db
    .prepare('SELECT * FROM images WHERE width < ? OR height < ? ORDER BY width * height ASC LIMIT ?')
    .all(target.width, target.height, limit);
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
  const target = getStandardResolution(
    opts.standard || settings.enhance?.standard || '2k',
    settings.enhance || {}
  );

  // 自动档：先识别内容类型与退化程度，再挑模型 + 定后处理参数。
  // 不在这里直接返回，而是把「解析后的模型 + 补细节参数」写回局部变量，
  // 让后面的 onnx / AI / 插值三条分支照常执行 —— 三条路都只需要同一个 finish。
  /** @type {ReturnType<typeof planEnhance>|null} */
  let autoPlan = null;
  if (isAutoEnhance(modelId)) {
    autoPlan = await buildEnhancePlan(row);
    modelId = autoPlan.model;
    opts = {
      ...opts,
      finish: { sharpen: autoPlan.finish.sharpen, clahe: autoPlan.finish.clahe, denoise: autoPlan.denoise },
    };
  }

  if (autoPlan && typeof opts.onPlan === 'function') opts.onPlan(autoPlan);

  // 真·AI 超分走独立分支：内置 Real-ESRGAN / 社区 ESRGAN 模型 / Real-CUGAN / Transformer（Swin2SR）
  const isAiUpscale =
    isAiModel(modelId) ||
    isCommunityModel(modelId) ||
    String(modelId || '').startsWith('cugan:') ||
    String(modelId || '').startsWith('onnx:');
  if (String(modelId || '').startsWith('onnx:')) {
    return enhanceImageTransformer(id, row, target, modelId, opts.onProgress, opts.finish || {});
  }
  if (isAiUpscale) return enhanceImageAi(id, row, target, modelId, opts.onProgress, opts.finish || {});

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
    const s = stages[i];
    const last = i === stages.length - 1;
    let pipeline = sharp(source, { failOn: 'none' }).resize(s.width, s.height, { kernel });
    if (last) {
      if (model.blur) pipeline = pipeline.blur(model.blur);
      // 锐化统一走「补细节」管线：亮度通道锐化 + 可选局部对比，
      // 比直接 sharpen 更不容易在平坦区放大噪点
      pipeline = withDetailFinish(pipeline, {
        sharpen: Number(opts.finish?.sharpen ?? model.sharpen) || 0,
        clahe: Number(opts.finish?.clahe) || 0,
        denoise: opts.finish?.denoise || '',
      });
      pipeline = encode(pipeline, format);
    } else {
      // 中间产物用无损 PNG，避免一轮 JPEG 压缩把下一轮的素材先弄脏
      pipeline = pipeline.png();
    }
    const out = await pipeline.toBuffer({ resolveWithObject: true });
    data = out.data;
    info = out.info;
    source = data; // 下一轮直接吃上一轮的像素
    if (typeof opts.onProgress === 'function') {
      opts.onProgress(Math.min(0.95, ((i + 1) / stages.length) * 0.9), { indeterminate: false });
    }
  }
  return await writeEnhancedBuffer(id, row, data, info);
}

/**
 * Transformer 系超分（Swin2SR）：重建更自然、伪影更少，但比 ESRGAN/CUGAN 慢一个量级。
 * 流程：Swin2SR 放大 → sharp 精确贴合到「刚好达到标准」→ 覆盖原文件。
 */
async function enhanceImageTransformer(id, row, target, modelId, onProgress, finish = {}) {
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

  const tmpOut = `${row.abs_path}.sr-out.png`;
  try {
    const { width, height } = await runSr({ repo: model.repo, inputPath: row.abs_path, outputPath: tmpOut, onProgress });
    const f = Math.max(target.width / width, target.height / height);
    let pipeline = sharp(tmpOut, { failOn: 'none' });
    if (Math.abs(f - 1) > 0.01) {
      pipeline = pipeline.resize(Math.max(1, Math.round(width * f)), Math.max(1, Math.round(height * f)), {
        kernel: 'lanczos3',
      });
    }
    pipeline = withDetailFinish(pipeline, {
      sharpen: Number(finish.sharpen) || 0,
      clahe: Number(finish.clahe) || 0,
      denoise: finish.denoise || '',
      // 超分倍率高于目标时会缩回去，缩小本身会把细节抹平，锐化要按比例补回来
      shrink: f < 1 ? 1 / f : 1,
    });
    const { data, info } = await encode(pipeline, format).toBuffer({ resolveWithObject: true });
    return await writeEnhancedBuffer(id, row, data, info);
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
 * - deblur:nafnet → NAFNet 分块推理（AI，需要先下载权重）
 * - deblur-detail → Richardson–Lucy 反卷积 + 亮度细节回注（本地，秒级）
 */
async function enhanceImageDeblur(id, row, modelId, opts = {}) {
  // 细节修复的耗时与分辨率成正比、内部没有逐块回调，先报「说不清进度」而不是一直 0%
  opts.onProgress?.(0, { indeterminate: true });
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const format = meta.format || 'jpeg';
  // 内容类型只影响参数（文档收着做、人像偏保守），缓存里有就直接用，没有按通用处理
  let kind = 'other';
  try {
    const cached = cachedContent(id);
    if (cached?.kind) kind = cached.kind;
  } catch {
    /* 缓存读取失败按通用处理 */
  }

  if (deblur.isAiDeblurModel(modelId)) {
    const r = await deblur.aiDeblurBuffer(modelId, row.abs_path, { onProgress: opts.onProgress, format });
    return writeEnhancedBuffer(id, row, r.data, { width: r.width, height: r.height });
  }

  const r = await deblur.deblurBuffer(row.abs_path, {
    width: meta.width,
    height: meta.height,
    format,
    kind,
    algorithm: modelId,
  });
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
 * 压缩噪点 / 低质图的判据：每像素字节数越低，说明 JPEG 压缩越狠、噪点越重 */
function isNoisyImage(row, curW, curH) {
  const px = Math.max(1, (curW || row.width) * (curH || row.height));
  const bpp = (row.size_bytes || 0) / px;
  return bpp < 0.3; // 典型高质量 JPEG 约 0.5~1.5 B/像素
}

/**
 * 单次超分：返回 { outPath, isTemp }。denoise / conservative 只有 Real-CUGAN 引擎才用。
 * @param {{engine?:string, name?:string, scale?:number, denoise?:number, conservative?:boolean}} spec
 */
async function runOneStage({ engine, name, scale, denoise, conservative }, inputPath, curW, curH, onProgress, tag = '') {
  // tag 区分「第几轮」：多轮超分时若同名，后一轮会覆盖正在读的上一轮产物
  const tmpOut = `${inputPath}.stage-${engine}${tag}.png`;
  const tile = aiPassTiling({ engine, scale, pixels: (curW || 0) * (curH || 0) });
  try {
    await runUpscale({ inputPath, outputPath: tmpOut, modelName: name, scale, tile, onProgress, engine, denoise, conservative });
    return tmpOut;
  } catch (err) {
    // 不分块在弱显卡上可能撑不住：退回「原生 4× + 分块」再把结果缩回本轮规划尺寸。
    // 4× 分块是实测唯一可靠的组合；宁可多算一轮，也不能把错位方块写回原图。
    if (tile || scale === 4 || engine !== 'realesrgan') throw err;
    console.warn(`[enhance] ${scale}× 不分块失败，改用 4× + 分块重试：`, err?.message || err);
    const big = `${inputPath}.stage-${engine}${tag}-x4.png`;
    const fit = `${inputPath}.stage-${engine}${tag}-fit.png`;
    try {
      await runUpscale({ inputPath, outputPath: big, modelName: name, scale: 4, tile: 256, onProgress, engine });
      await sharp(big, { failOn: 'none' })
        .resize(Math.max(1, Math.round(curW * scale)), Math.max(1, Math.round(curH * scale)), {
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
async function enhanceImageAi(id, row, target, modelId, onProgress, finish = {}) {
  const spec = parseAiModel(modelId);
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const format = meta.format || 'jpeg';
  const curW = meta.width || row.width;
  const curH = meta.height || row.height;

  const needed = Math.max(target.width / (curW || 1), target.height / (curH || 1));
  if (needed <= 1.001) return unchangedResult(row);
  assertTargetFeasible(Math.round(curW * needed), Math.round(curH * needed));

  // 两级：先降噪再放大（Real-CUGAN 可用 + 判定为噪点重的图）
  const cuganModels = cuganInstalled() ? listCuganModels() : [];
  const preDenoise = cuganModels.length > 0 && (Boolean(finish.denoise) || isNoisyImage(row, curW, curH));
  const denoiseLevel = finish.denoise === 'strong' ? 3 : finish.denoise === 'mild' ? 1 : 2;

  const tmps = [];
  try {
    let inputPath = row.abs_path;
    let stageW = curW;
    let stageH = curH;

    if (preDenoise) {
      // models-se 是唯一带 denoise1/2/3 全套 2× 权重的目录（pro 只有 denoise3x、nose 没有降噪）
      const twoX = cuganModels.find((m) => m === 'models-se') || cuganModels[0];
      const denoised = await runOneStage(
        { engine: 'realcugan', name: twoX, scale: 2, denoise: denoiseLevel, conservative: true },
        inputPath,
        stageW,
        stageH,
        onProgress
      );
      tmps.push(denoised);
      const dm = await sharp(denoised, { failOn: 'none' }).metadata();
      inputPath = denoised;
      stageW = dm.width || stageW * 2;
      stageH = dm.height || stageH * 2;
    }

    /**
     * 高画质目标（4K/8K）强制拆成多轮小倍率：一次跑 4× 再让 sharp 硬拉到 8K，
     * 等于把一半像素交给插值，细节发糊、边缘涂抹。规划器把总倍率平均分配，
     * 每轮 AI 只补 1~2 倍，中间产物仍受内存保护线约束。
     */
    const highQuality = isHighQualityTarget(target.width, target.height);
    const rest = Math.max(target.width / (stageW || 1), target.height / (stageH || 1));
    const stages = planUpscaleStages({
      curW: stageW,
      curH: stageH,
      targetW: target.width,
      targetH: target.height,
      maxPerPass: spec.scalable ? 4 : Math.min(spec.maxScale, 4),
      maxRounds: MAX_AI_ROUNDS,
      minRounds: highQuality && rest > 1.2 ? 2 : 1,
      integerScale: true,
      guardPixels: MEMORY_GUARD_PIXELS,
    });
    for (let i = 0; i < stages.length; i += 1) {
      const s = stages[i];
      const upscaled = await runOneStage(
        { engine: spec.engine, name: spec.name, scale: s.scale },
        inputPath,
        stageW,
        stageH,
        onProgress,
        `-r${i}`
      );
      tmps.push(upscaled);
      const upMeta = await sharp(upscaled, { failOn: 'none' }).metadata();
      inputPath = upscaled;
      stageW = upMeta.width || stageW * s.scale;
      stageH = upMeta.height || stageH * s.scale;
    }

    // 精确贴合到标准
    const f = Math.max(target.width / stageW, target.height / stageH);
    let pipeline = sharp(inputPath, { failOn: 'none' });
    if (Math.abs(f - 1) > 0.01) {
      pipeline = pipeline.resize(Math.max(1, Math.round(stageW * f)), Math.max(1, Math.round(stageH * f)), {
        kernel: 'lanczos3',
      });
    }
    // 超分只把像素变多；细节与锐度在这里补（降噪已经在前面做过就不再重复）
    pipeline = withDetailFinish(pipeline, {
      sharpen: Number(finish.sharpen) || 0,
      clahe: Number(finish.clahe) || 0,
      denoise: preDenoise ? '' : finish.denoise || '',
      // AI 的倍率通常高于目标（2× 输出再缩回标准尺寸），缩小会抹平细节：
      // 按缩小比例把锐化补回来，否则「放大了 2 倍又缩回去」等于白跑
      shrink: f < 1 ? 1 / f : 1,
    });

    const { data, info } = await encode(pipeline, format).toBuffer({ resolveWithObject: true });
    return await writeEnhancedBuffer(id, row, data, info);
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

/**
 * 覆盖写回后的缓存版本号：与 edit.js 的 persistEdit 同一理由——
 * 原图/缩略图是 7 天强缓存，DTO 的 ?v= 取自 fs_mtime，不刷新就永远看不到新图
 */
function bumpFsMtime(row) {
  let v = Number(row.fs_mtime || 0) + 1;
  try {
    v = Math.max(Math.round(fs.statSync(row.abs_path).mtimeMs / 1000), v);
  } catch {
    /* 用递增兜底 */
  }
  return v;
}

/** 把 Buffer 写回原文件，复用增强后的元数据更新逻辑 */
async function writeEnhancedBuffer(id, row, data, info) {
  // 切库校验：解码 + 增强可能耗时数秒，db 已指向新库时按 id UPDATE 会改到同号的另一张图
  const gen = getLibraryGeneration();
  // 覆盖前留原件，支持撤销（增强同样不可逆）
  await pushEditBackup(row, 'enhance');
  if (gen !== getLibraryGeneration()) throw new Error('资源库已切换，本次增强已中止（原图未被修改）');
  await writeFileAtomic(row.abs_path, data);
  const newHash = await computePHash(data).catch(() => '');
  if (gen !== getLibraryGeneration()) {
    throw new Error('资源库已切换：原图已写回，但元数据未更新（重新扫描该库即可修复）');
  }
  // md5 随内容更新（importer 外部改名/移动的重定位要校验它）
  db.prepare(
    'UPDATE images SET width = ?, height = ?, size_bytes = ?, phash = ?, fs_mtime = ?, md5 = ? WHERE id = ?'
  ).run(info.width, info.height, data.length, newHash, bumpFsMtime(row), md5Buffer(data), id);
  if (newHash) indexPhash(id, newHash);
  if (clip.clipReady()) clip.reembed(id, row.abs_path); // 内容已改变，重建深度特征
  instance.reembed(id, row.abs_path); // 实例级特征同步重建
  invalidateQuality(id); // 清晰度缓存同步失效，下次分组时重算
  await removeThumbFiles(id, row.thumb);
  // 非破坏派生图按旧原图渲染，物理写回后作废
  try {
    nd.removeDerived(id);
  } catch {
    /* 清不掉不影响本次写回 */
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
async function callRemoteService(service, buf, mime) {
  if (!service?.uploadUrl) throw new Error('未配置上传地址');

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
    body = buf;
  } else {
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    const mp = buildMultipart(service.params || [], {
      field: service.fileField || 'file',
      filename: `image.${ext}`, // 固定 ASCII 文件名，避免中文名在部分服务端出问题
      mime,
      buffer: buf,
    });
    headers['Content-Type'] = mp.contentType;
    body = mp.body;
  }

  // 线上增强服务常是用户自建的（本机 / 局域网），这条通道显式允许私网地址；
  // 其余出站请求仍然默认拒绝，避免把「用户可控 URL」变成内网探测器。
  const up = await httpFetch(service.uploadUrl, { method, headers, body }, { allowPrivate: true });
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
      { headers: service.apiKey ? { Authorization: `Bearer ${service.apiKey}` } : {} },
      { allowPrivate: true }
    );
    if (!dl.ok) throw new Error(`下载结果失败（HTTP ${dl.status}）`);
    resultBuf = Buffer.from(await dl.arrayBuffer());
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
export async function enhanceImageRemote(id, service) {
  const row = getImage(id);
  if (!row || !row.abs_path) throw new Error('图片不存在');
  try {
    return await enhanceImageRemoteInner(id, service);
  } catch (err) {
    throw translateError(err, row.abs_path);
  }
}

async function enhanceImageRemoteInner(id, service) {
  const row = getImage(id);
  if (!row || !row.abs_path) throw new Error('图片不存在');
  if (!fs.existsSync(row.abs_path)) throw new Error('本地文件不存在（可能已被移动或删除）');

  const buf = await fsp.readFile(row.abs_path);
  const meta = await sharp(row.abs_path, { failOn: 'none' }).metadata();
  const mime = meta.format === 'png' ? 'image/png' : meta.format === 'webp' ? 'image/webp' : 'image/jpeg';

  const { resultBuf, info } = await callRemoteService(service, buf, mime);
  // 写入统一交给 writeEnhancedBuffer（避免重复写同一文件、加大被占用概率）
  return writeEnhancedBuffer(id, row, resultBuf, {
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
