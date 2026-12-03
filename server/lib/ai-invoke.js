// @ts-check
/**
 * AI 子进程调用层：参数拼装、输出解读、退出状态映射。
 *
 * 以前这些都内联在 runUpscale 的 Promise 回调里，想验证「CUGAN 的 -n 到底是降噪等级还是模型名」
 * 「退出码 1 时提示里有没有带上尾部输出」只能真装一份 43MB 运行库加一张图去跑。
 * 现在参数与判读都是纯函数，进程创建可以注入，契约测试用假 spawn 就能覆盖全部分支。
 */

/**
 * 从一段输出里取进度。
 * exe 用 `\r` 原地刷新，一段数据里可能出现多个百分比，只有最后一个是当前进度。
 * @param {string} text
 * @returns {number|null} 0~1；没有百分比时返回 null（调用方据此保持上一次进度）
 */
export function progressPercent(text) {
  const hits = [...String(text || '').matchAll(/(\d+(?:\.\d+)?)%/g)];
  if (!hits.length) return null;
  const p = Number(hits[hits.length - 1][1]);
  if (!Number.isFinite(p)) return null;
  return Math.min(1, Math.max(0, p / 100));
}

/**
 * Real-CUGAN 的降噪档位。
 *
 * 目录里的档位不是都齐（models-pro 只有 denoise3x，models-nose 完全没有），
 * 指定的档位权重不存在时 CUGAN 会直接崩（0xC0000409），必须回落到 -1（不降噪）。
 * @param {number} denoise 期望档位（0 表示不降噪）
 * @param {(level:number)=>boolean} hasWeight 该档位权重是否存在
 */
export function resolveCuganDenoise(denoise, hasWeight) {
  const want = Number.isFinite(denoise) && denoise > 0 ? Math.min(3, Math.round(denoise)) : -1;
  if (want < 0) return -1;
  return hasWeight(want) ? want : -1;
}

/**
 * 命令行参数。
 *
 * 两个程序的参数语义完全不同，不能共用一份：
 * - realesrgan：`-n` 是模型名，`-s` 是放大倍率；
 * - realcugan：`-m` 是模型目录，`-n` 是降噪等级（-1 表示不降噪），`-c` 是 syncgap。
 * 以前按 realesrgan 的语义传 `-n <目录名> -d <等级> -c`，CUGAN 直接以退出码 1 结束，
 * 两级降噪从来没真正跑过。
 *
 * @param {object} opts
 * @param {string} [opts.engine] realesrgan / realcugan
 * @param {string} opts.inputPath
 * @param {string} opts.outputPath
 * @param {string} opts.modelName
 * @param {number} [opts.scale]
 * @param {number} [opts.tile] 分块尺寸，0 表示不分块
 * @param {number} [opts.denoise] 期望降噪档位（仅 CUGAN）
 * @param {boolean} [opts.conservative] 保守修复（仅 CUGAN，syncgap 用 3）
 * @param {number} [opts.cuganDenoise] 已解析过的实际档位（省略时按 denoise 直取）
 * @returns {string[]}
 */
export function buildUpscaleArgs({
  engine = 'realesrgan',
  inputPath,
  outputPath,
  modelName,
  scale = 4,
  tile = 0,
  denoise = 0,
  conservative = false,
  cuganDenoise,
}) {
  const level =
    cuganDenoise === undefined
      ? // 没有权重信息时只能按「档位都在」乐观处理；真正的回落由调用方查文件后传 cuganDenoise
        resolveCuganDenoise(denoise, () => true)
      : cuganDenoise;
  const args =
    engine === 'realcugan'
      ? [
          '-i', inputPath,
          '-o', outputPath,
          '-m', modelName,
          '-s', String(scale),
          '-n', String(level),
          // syncgap 越大块间越一致：保守修复用 3（官方默认），普通调用 2 换一点速度
          '-c', conservative ? '3' : '2',
        ]
      : ['-i', inputPath, '-o', outputPath, '-n', modelName, '-s', String(scale)];
  if (tile) args.push('-t', String(tile));
  return args;
}

/** 统一的取消错误：调用方按 name 区分「用户取消」和「真的失败」 */
export function abortError() {
  const err = new Error('已取消');
  err.name = 'AbortError';
  return err;
}

/**
 * 启动 AI 子进程并把它包装成 Promise。
 *
 * 中止要能打断正在跑的这一张（8K 图能跑几分钟）：signal 触发直接 kill，
 * close 事件随后会带着非 0 退出码回来，这里必须先认「已取消」而不是把 kill 当成超分失败。
 *
 * @param {object} opts
 * @param {string} opts.exe
 * @param {string[]} opts.args
 * @param {string} [opts.cwd]
 * @param {Function} opts.spawnFn child_process.spawn（测试注入假实现）
 * @param {(p:number)=>void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @param {()=>boolean} [opts.outputExists] 退出码 0 时校验产物是否真的落盘
 * @returns {Promise<{output:string}>}
 */
export function spawnUpscaleProcess({
  exe,
  args,
  cwd,
  spawnFn,
  onProgress,
  signal,
  outputExists = () => true,
}) {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };

    let child;
    try {
      child = spawnFn(exe, args, { cwd, windowsHide: true });
    } catch (err) {
      reject(signal?.aborted ? abortError() : new Error(`无法启动 AI 程序：${err?.message || err}`));
      return;
    }

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        /* 进程已退出 */
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let out = '';
    let err = '';
    const scan = (chunk) => {
      const p = progressPercent(chunk);
      if (p != null) onProgress?.(p);
    };

    child.stdout?.on('data', (d) => {
      const s = String(d);
      out += s;
      scan(s);
    });
    child.stderr?.on('data', (d) => {
      const s = String(d);
      err += s;
      scan(s);
    });
    child.on('error', (e) => {
      done(reject, signal?.aborted ? abortError() : new Error(`无法启动 AI 程序：${e?.message || e}`));
    });
    child.on('close', (code) => {
      if (signal?.aborted) return done(reject, abortError());
      if (code === 0) {
        let exists;
        try {
          exists = outputExists();
        } catch {
          exists = false;
        }
        if (exists) return done(resolve, { output: out + err });
        return done(
          reject,
          new Error(`AI 超分未生成输出文件：${(err || out).slice(-300) || '无输出'}`)
        );
      }
      done(reject, new Error(`AI 超分失败（退出码 ${code}）：${(err || out).slice(-300) || '无输出'}`));
    });
  });
}
