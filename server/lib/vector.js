// @ts-check
/**
 * 向量小工具（纯函数）。
 *
 * 以图搜图现在会同时编码「整图 / 水平翻转 / 中心裁切」三个视图，
 * 再把它们合成一个查询向量（多视图查询扩展，检索领域的标准做法：
 * 翻转与裁切后的画面仍属于同一个检索意图，平均后对构图差异更稳）。
 *
 * 关键点：必须先逐视图归一化再求平均，最后再归一化一次。
 * 如果直接把原始向量相加，范数大的视图（画面更复杂、激活更强）会独占权重，
 * 平均就退化成「只看整图」。
 */

/**
 * 多个同维向量 → 单位向量（先各自归一化，再平均，再归一化）。
 * 空输入返回 null；全零向量也返回 null（否则后续点积恒为 0，调用方无法区分「没算出来」）。
 * @param {ArrayLike<number>[]} vecs
 * @returns {Float32Array|null}
 */
export function averageUnit(vecs = []) {
  const list = (vecs || []).filter((v) => v && v.length);
  if (!list.length) return null;
  const dim = list[0].length;
  if (!dim) return null;
  const sum = new Float32Array(dim);
  for (const v of list) {
    if (v.length !== dim) continue; // 维度不一致的视图直接丢弃，不把错位数据加进来
    let norm = 0;
    for (let i = 0; i < dim; i++) norm += v[i] * v[i];
    norm = Math.sqrt(norm);
    if (!norm) continue;
    for (let i = 0; i < dim; i++) sum[i] += v[i] / norm;
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += sum[i] * sum[i];
  norm = Math.sqrt(norm);
  if (!norm) return null;
  for (let i = 0; i < dim; i++) sum[i] /= norm;
  return sum;
}
