// @ts-check
/**
 * 分块超分（IO 部分，规划在 upscale-plan.js）。
 *
 * 这是**所有图**的统一放大路径，不只给大图兜底：
 * 源图按 1280px 切块（每块四周多给 32px 上下文），逐块调模型跑原生 4×，
 * 再把每块产物缩放到它在目标画布上的矩形、只抠「核心区」拼回去。
 *
 * 好处：内存峰值只与一块有关（大图不会再被内存保护线整段跳过），
 * 小图只有 1~2 块、开销与整图跑一次 4× 基本相同，画质与行为完全一致。
 * 每块都是独立整图，所以不会踩到 ncnn `-t` 与 `-s≠4` 组合的错位方块问题。
 */
import fsp from 'node:fs/promises';
import sharp from 'sharp';
import { runUpscale } from '../ai-upscale.js';
import { planUpscaleTiles } from './upscale-plan.js';

/** 每块核心边长（源像素）：太小模型缺上下文、进程启动开销占比高；太大显存吃紧 */
export const TILE_SOURCE_PX = 1280;
/** 每块四周多取的上下文：32px 足够让模型把块边界当成「内部」处理 */
export const TILE_PAD_PX = 32;
/** 分块产物上限：RGB raw 画布 = 像素 × 3 字节，150MP ≈ 450MB，再大就别拼了 */
export const TILE_OUTPUT_MAX_PIXELS = 150_000_000;

/**
 * 把一块的「核心区」按行拷进画布。
 * @param {Buffer} raw 缩放后的整块像素
 * @param {{dw:number, dh:number, cx:number, cy:number, cw:number, ch:number, dx:number, dy:number}} t
 * @param {number} canvasW
 * @param {Buffer} canvas
 * @param {number} channels
 */
function copyCore(raw, t, canvasW, canvas, channels) {
  const rowBytes = t.cw * channels;
  for (let row = 0; row < t.ch; row += 1) {
    const srcOff = ((t.cy + row) * t.dw + t.cx) * channels;
    // 缩放取整极端情况下可能差 1 行，越界就停，宁可少一行也不能写坏画布
    if (srcOff + rowBytes > raw.length) break;
    const dstOff = ((t.dy + t.cy + row) * canvasW + (t.dx + t.cx)) * channels;
    raw.copy(canvas, dstOff, srcOff, srcOff + rowBytes);
  }
}

/**
 * 分块超分；目标过大 / 中途某块失败都返回 null（由调用方回退），不抛错。
 * @param {object} opts
 * @param {string} opts.inputPath
 * @param {string} opts.tmpBasePath 临时文件前缀（放源图同目录，保证有写权限）
 * @param {{engine:string, name:string}} opts.spec
 * @param {number} opts.width
 * @param {number} opts.height
 * @param {number} opts.targetW
 * @param {number} opts.targetH
 * @param {(p:number, extra?:{indeterminate?:boolean})=>void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal] 取消信号：逐块检查，中止后不再启动下一块
 * @returns {Promise<{data:Buffer, width:number, height:number, scale:number, modelScale:number, tiles:number}|null>}
 */
export async function tiledUpscale({ inputPath, tmpBasePath, spec, width, height, targetW, targetH, onProgress, signal }) {
  const plan = planUpscaleTiles({
    width,
    height,
    targetW,
    targetH,
    tile: TILE_SOURCE_PX,
    pad: TILE_PAD_PX,
  });
  if (plan.outW * plan.outH > TILE_OUTPUT_MAX_PIXELS) {
    console.warn(
      `[enhance] 分块超分不可用：目标 ${plan.outW}×${plan.outH}` +
        `（${((plan.outW * plan.outH) / 1e6).toFixed(0)}MP）超出拼接上限 ${TILE_OUTPUT_MAX_PIXELS / 1e6}MP`
    );
    return null;
  }

  const channels = 3;
  const canvas = Buffer.alloc(plan.outW * plan.outH * channels);
  // CUGAN 权重是原生 2×，其余（ESRGAN 系）都是原生 4×
  const tileScale = spec.engine === 'realcugan' ? 2 : 4;
  let modelScale = tileScale;

  for (let i = 0; i < plan.tiles.length; i += 1) {
    // 每块之间响应取消：一块 1280px 的 4× 也要跑几秒，攒到整张拼完再取消没有意义
    signal?.throwIfAborted();
    const t = plan.tiles[i];
    const tin = `${tmpBasePath}.tile-in-${i}.png`;
    const tout = `${tmpBasePath}.tile-out-${i}.png`;
    try {
      await sharp(inputPath, { failOn: 'none', limitInputPixels: false })
        .extract({ left: t.ex, top: t.ey, width: t.ew, height: t.eh })
        .png()
        .toFile(tin);
      await runUpscale({
        inputPath: tin,
        outputPath: tout,
        modelName: spec.name,
        scale: tileScale,
        engine: spec.engine,
        // 逐块的百分比没有意义（外层按块数报进度），这里不接
        onProgress: undefined,
        signal,
      });
      const outMeta = await sharp(tout, { failOn: 'none' }).metadata();
      modelScale = Math.max(1, Math.round((outMeta.width || t.ew * tileScale) / Math.max(1, t.ew)));
      const raw = await sharp(tout, { failOn: 'none', limitInputPixels: false })
        .resize(t.dw, t.dh, { kernel: 'lanczos3', fit: 'fill' })
        .removeAlpha()
        .raw()
        .toBuffer();
      copyCore(raw, t, plan.outW, canvas, channels);
    } catch (err) {
      // 取消不是「这一块失败」：必须冒出去，否则外层会用一张拼了一半的结果写回原图
      if (signal?.aborted) throw err;
      // 分块只是大图的兜底路径：某一块失败就整体回退，不能把拼了一半的图画回去
      console.warn(`[enhance] 分块超分在第 ${i + 1}/${plan.tiles.length} 块中断：`, err?.message || err);
      return null;
    } finally {
      // 逐块清理：几十块 × 每块几十 MB 的中间 PNG 不能攒到最后
      await fsp.rm(tin, { force: true }).catch(() => {});
      await fsp.rm(tout, { force: true }).catch(() => {});
    }
    onProgress?.(Math.min(0.95, ((i + 1) / plan.tiles.length) * 0.9));
  }

  return {
    data: canvas,
    width: plan.outW,
    height: plan.outH,
    scale: plan.scale,
    modelScale,
    tiles: plan.tiles.length,
  };
}
