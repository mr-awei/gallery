/**
 * 格式转换：能力表 / 预检 / 批量任务 / 进度。
 * 由 api.ts 组合进统一的 `api` 对象。
 */
import { request } from './core';

export interface ConvertFormat {
  key: string;
  label: string;
  ext: string;
  mime: string;
  /** lossless = 逐像素无损；near = 近似无损；limited = 硬限制；lossy = 有损 */
  group: 'lossless' | 'near' | 'limited' | 'lossy';
  alpha: boolean;
  maxDepth: number;
  maxSide?: number;
  popular?: boolean;
  limitation?: string;
  note: string;
}

export interface ConvertWarning {
  code: string;
  limitation?: string;
  message: string;
}

export interface ConvertPreflightItem {
  id: number;
  title: string;
  from: string;
  width?: number;
  height?: number;
  depth?: number;
  frames?: number;
  hasAlpha?: boolean;
  /** 已经是目标格式，会被跳过 */
  skip?: 'same';
  warnings: ConvertWarning[];
}

export interface ConvertBlockedItem {
  id: number;
  title?: string;
  reason: string;
}

export interface ConvertPreflight {
  ok: boolean;
  target: ConvertFormat;
  items: ConvertPreflightItem[];
  blocked: ConvertBlockedItem[];
  warningItems: number;
  sameItems: number;
}

export interface ConvertResult {
  id: number;
  ok: boolean;
  skipped?: boolean;
  /** 复用了上次转换生成的同源副本（原地更新，不再新增近似重复） */
  reused?: boolean;
  to?: string;
  mode?: 'copy' | 'overwrite';
  path?: string;
  newId?: number | null;
  backup?: string;
  reason?: string;
  error?: string;
  bytesBefore?: number;
  bytesAfter?: number;
}

export interface ConvertJobStatus {
  running: boolean;
  cancelled: boolean;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  to: string;
  mode: string;
  /** 副本保存位置（空字符串 = 与原图同目录） */
  outDir: string;
  currentId: number | null;
  currentTitle: string;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string;
  results: ConvertResult[];
  failures: ConvertResult[];
  /** 失败项 id：用于「只重试失败项」 */
  failedIds: number[];
}

export interface ConvertStartResult {
  ok: boolean;
  job: ConvertJobStatus;
  sameItems: number;
  blocked: ConvertBlockedItem[];
}

export interface ConvertConfirmPayload {
  error: string;
  code: 'convert_confirm';
  target: ConvertFormat;
  items: ConvertPreflightItem[];
  blocked: ConvertBlockedItem[];
  sameItems: number;
}

export const convertAPI = {
  /** refresh=true 用于「重新检测」：服务端默认会缓存探测失败的结果 */
  convertFormats: (refresh = false) =>
    request<{
      ok: boolean;
      magick: { available: boolean; version: string; error: string; quantum: number; hdri: boolean };
      formats: ConvertFormat[];
    }>(`/api/convert/formats${refresh ? '?refresh=1' : ''}`, { cache: 'no-store' }),
  convertPreflight: (ids: number[], to: string) =>
    request<ConvertPreflight>('/api/convert/preflight', {
      method: 'POST',
      body: JSON.stringify({ ids, to }),
    }),
  convertStart: (body: {
    ids: number[];
    to: string;
    mode: 'copy' | 'overwrite';
    /** 副本保存位置：不传 = 与原图同目录；覆盖模式忽略 */
    outDir?: string;
    noCompression?: boolean;
    background?: string;
    acknowledged?: boolean;
  }) =>
    request<ConvertStartResult>('/api/convert/start', {
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs: 120000,
    }),
  convertStatus: () => request<ConvertJobStatus>('/api/convert/status', { cache: 'no-store' }),
  convertCancel: () => request<{ ok: boolean } & ConvertJobStatus>('/api/convert/cancel', { method: 'POST' }),
  /** 只重试上一轮的失败项（沿用同一目标格式与保存方式） */
  convertRetry: () => request<{ ok: boolean; job: ConvertJobStatus }>('/api/convert/retry', { method: 'POST' }),
};
