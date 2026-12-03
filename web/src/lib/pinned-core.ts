/**
 * 工具栏偏好的清洗与合并（纯函数）。
 *
 * 抽出来是为了能单测「远端优先 / 本地补齐」的规则：
 * 升级后第一次启动时，服务端可能还没有这份配置，本地 localStorage 里却是用户之前的设置，
 * 这两份谁覆盖谁直接决定用户要不要重新配一遍。
 */

export type PinnedMap = Record<string, string[]>;

/** 只接受字符串数组；类型不对返回 null（调用方据此区分「配置为空」与「没有这项配置」） */
export function cleanPinned(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((x): x is string => typeof x === 'string');
}

/**
 * 合并服务端配置与本地兜底。
 * - 服务端已有的项优先（可能刚在另一个窗口/另一台设备改过）；
 * - 本地只补齐服务端缺失的项，避免升级后配置从零开始；
 * - 空数组是合法状态（用户就是想把所有项塞回「更多」），不能当成缺失。
 */
export function mergePinned(remote: unknown, local: PinnedMap): PinnedMap {
  const out: PinnedMap = {};
  if (remote && typeof remote === 'object') {
    for (const [name, value] of Object.entries(remote as Record<string, unknown>)) {
      const clean = cleanPinned(value);
      if (clean) out[name] = clean;
    }
  }
  for (const [name, keys] of Object.entries(local)) {
    if (!(name in out)) out[name] = keys;
  }
  return out;
}
