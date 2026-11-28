/**
 * 应用内拖拽的 MIME 约定（一处定义，三端共用）。
 *
 * 以前卡片 / 文件夹树 / 标签面板各写一份字符串字面量，改一处漏一处就会出现
 * 「拖到文件夹没反应」这种只在一个方向坏掉的问题。统一收在这里。
 */

/** 卡片：携带被拖动的图片 id（逗号分隔，多选时是整批） */
export const IMAGE_MIME = 'application/x-tuku-image-id';

/** 标签：携带标签名，拖到卡片上 = 给这张图打标签 */
export const TAG_MIME = 'application/x-tuku-tag';

/** 文件夹：携带文件夹 id，用于同父级内拖动排序 */
export const FOLDER_MIME = 'application/x-tuku-folder-id';

/**
 * 系统拖出再拖回窗口时（桌面端 dragOut 走的是原生拖拽），drop 事件里只有
 * `dataTransfer.files`，自定义 MIME 一个字都拿不到 —— 于是「拖卡片到侧栏文件夹」
 * 在桌面端永远没反应。这里维护一个 磁盘路径 → 素材 id 的小索引（只登记当前可见的卡片），
 * drop 时按路径反查回 id。
 */
const pathIndex = new Map<string, number>();

/** 拖拽开始时登记：一张图可能有多个 id（理论重名），后者覆盖前者即可 */
export function registerDragPath(p: string | undefined, id: number) {
  if (!p) return;
  pathIndex.set(p.toLowerCase(), id);
}

/** 从拖拽数据里取图片 id：优先自定义 MIME，退回按文件路径反查 */
export function idsFromDataTransfer(dt: DataTransfer | null | undefined): number[] {
  if (!dt) return [];
  const raw = dt.getData(IMAGE_MIME);
  if (raw) {
    const ids = raw
      .split(',')
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (ids.length) return ids;
  }
  const out: number[] = [];
  const files = dt.files;
  if (files && files.length) {
    for (const f of Array.from(files)) {
      const p = String((f as { path?: string }).path || f.name || '').toLowerCase();
      const id = pathIndex.get(p);
      if (id && !out.includes(id)) out.push(id);
    }
  }
  return out;
}
