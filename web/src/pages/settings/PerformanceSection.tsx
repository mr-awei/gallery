import { useState } from 'react';
import i18n from '../../i18n';
import type { PerfSnapshot, PerformanceConfig, Settings } from '../../types';
import { usePerfSnapshot } from '../../lib/perf-live';
import Card from './Card';

/**
 * 性能与加速。
 *
 * 这一页要说清三件事，且都不能掺水：
 * 1. 现在机器忙不忙（CPU / 内存 / 事件循环延迟，2 秒一采样）；
 * 2. 后台在干什么（缩略图 / 预览队列），为什么「预览慢」；
 * 3. 加速开关到底能改什么 —— 硬件加速需要重启，CPU 线程数立刻作用于下一次导入。
 *
 * GPU 只报「模型跑在哪块设备」，不编显存占用/利用率：那两个数要厂商 SDK
 * （NVML / DXGI），拿不到就得说拿不到，不能给个假数字让用户以为在监测。
 */

const LEVEL_KEY: Record<PerfSnapshot['level'], string> = {
  idle: 'k87bb5bbc',
  normal: 'kfd6e80f1',
  busy: 'k33be8584',
  hot: 'kd8dd6b79',
};

const LEVEL_COLOR: Record<PerfSnapshot['level'], string> = {
  idle: 'var(--ok)',
  normal: 'var(--text)',
  busy: 'var(--warn)',
  hot: 'var(--err)',
};

function Meter({ label, percent, detail, tone }: { label: string; percent: number; detail: string; tone?: string }) {
  const pct = Math.max(0, Math.min(100, Math.round(percent)));
  return (
    <div className="perf-meter">
      <div className="perf-meter-head">
        <span>{label}</span>
        <b style={{ color: tone }}>{pct}%</b>
      </div>
      <div className="perf-meter-track">
        <i
          style={{
            width: `${pct}%`,
            background: tone || (pct >= 85 ? 'var(--err)' : pct >= 65 ? 'var(--warn)' : 'var(--accent)'),
          }}
        />
      </div>
      <div className="perf-meter-detail">{detail}</div>
    </div>
  );
}

export default function PerformanceSection({
  settings,
  patch,
}: {
  settings: Settings;
  patch: (p: Partial<Settings>) => void;
}) {
  const perf: PerformanceConfig = settings.performance || { autoTune: true, gpuAccel: true, cpuThreads: 0 };
  // 与状态栏共用同一个轮询（lib/perf-live.ts）：两处同时打开也只有一份请求
  const { snap, err } = usePerfSnapshot(2000);
  const [threads, setThreads] = useState(String(perf.cpuThreads || 0));

  const push = (next: Partial<PerformanceConfig>) => patch({ performance: { ...perf, ...next } });

  /** CPU 线程数：0 = 自动；大于核数没有意义，保存时就按核数夹紧 */
  const commitThreads = (raw: string) => {
    setThreads(raw);
    const n = Math.max(0, Math.min(32, Math.round(Number(raw) || 0)));
    if (raw.trim() === '' || n !== Number(raw)) setThreads(String(n));
    push({ cpuThreads: n });
  };

  const cores = snap?.cpu.cores || 0;
  const suggest = cores > 0 ? Math.max(2, Math.min(12, cores - 1)) : 0;
  const loopMean = snap?.eventLoop.meanMs ?? 0;
  // 事件循环延迟没有「百分比」概念，用 50ms 当满格（50ms 以上前台已经能感到顿）
  const loopPct = Math.min(100, (loopMean / 50) * 100);

  return (
    <>
      <Card
        title="实时状态"
        desc="每 2 秒采样一次。CPU 与内存是整机口径；事件循环延迟衡量的是本服务进程被拖住了多久。"
        badge={
          snap ? (
            <span className="settings-badge" style={{ color: LEVEL_COLOR[snap.level] }}>
              {i18n.t(LEVEL_KEY[snap.level])}
            </span>
          ) : (
            <span className="settings-badge">读取中</span>
          )
        }
      >
        {err && (
          <div className="hint" style={{ color: 'var(--err)', marginBottom: 8 }}>
            读取失败：{err}
          </div>
        )}
        {snap ? (
          <>
            <div className="perf-meters">
              <Meter
                label="CPU"
                percent={snap.cpu.percent}
                detail={`${snap.cpu.cores} 核 · ${snap.cpu.model}`}
              />
              <Meter
                label="内存"
                percent={snap.mem.usedPercent}
                detail={`已用 ${snap.mem.totalMB - snap.mem.freeMB} MB / 共 ${snap.mem.totalMB} MB`}
              />
              <Meter
                label="事件循环延迟"
                percent={loopPct}
                detail={`平均 ${snap.eventLoop.meanMs}ms · p99 ${snap.eventLoop.p99Ms}ms`}
                tone={loopMean >= 50 ? 'var(--err)' : loopMean >= 20 ? 'var(--warn)' : undefined}
              />
            </div>
            <div className="perf-facts">
              <div>
                <span>本进程内存</span>
                <b>
                  {snap.mem.processRssMB} MB <span className="hint">（堆 {snap.mem.heapUsedMB} MB）</span>
                </b>
              </div>
              <div>
                <span>后台队列</span>
                <b>
                  预览 {snap.queues.preview.running}/{snap.queues.preview.pending} 排队 · 缩略图{' '}
                  {snap.queues.thumb.running}/{snap.queues.thumb.pending} 排队
                </b>
              </div>
              <div>
                <span>AI 推理设备</span>
                <b>
                  {snap.gpu?.backend
                    ? String(snap.gpu.backend)
                    : '未检测（不影响采集、预览与图片处理）'}
                </b>
              </div>
              <div>
                <span>自动调优</span>
                <b style={{ color: snap.autoTune ? 'var(--ok)' : 'var(--muted)' }}>
                  {snap.autoTune ? '已开启（按负载收放并发）' : '已关闭（固定并发）'}
                </b>
              </div>
            </div>
          </>
        ) : (
          !err && <div className="hint">{i18n.t('kf140348a')}</div>
        )}
      </Card>

      <Card title="资源分配" desc="让软件在没有把电脑拖卡的前提下尽量用满硬件；改动随「保存设置」生效。">
        <div className="switch-row">
          <span>
            自动调优
            <div className="hint" style={{ marginTop: 2 }}>
              缩略图 / 预览等后台任务按整机负载自动加减并发：机器闲时多跑几路，你在做别的事时自动收回来。
            </div>
          </span>
          <input
            type="checkbox"
            checked={perf.autoTune !== false}
            onChange={(e) => push({ autoTune: e.target.checked })}
          />
        </div>

        <div className="field" style={{ marginTop: 10 }}>
          <label>CPU 线程数（解码 / 导入 / 生成缩略图）</label>
          <input
            type="number"
            min={0}
            max={32}
            value={threads}
            onChange={(e) => commitThreads(e.target.value)}
            style={{ width: 120 }}
          />
          <div className="hint" style={{ marginTop: 4 }}>
            0 = 自动。当前机器 {cores ? `${cores} 核，建议 ${suggest} 路` : '核数未知'}；显式设置后立即作用于下一次导入与缩略图补全。
          </div>
        </div>

        <div className="switch-row" style={{ marginTop: 10 }}>
          <span>
            硬件加速（GPU 光栅化 / 零拷贝）
            <div className="hint" style={{ marginTop: 2 }}>
              默认开启。开启后大图缩放与瀑布流滚动更多交给显卡合成；部分老显卡、远程桌面下可能闪屏或花屏，
              这种情况可以关掉。此开关需要重启应用才生效。
            </div>
          </span>
          <input
            type="checkbox"
            checked={perf.gpuAccel !== false}
            onChange={(e) => push({ gpuAccel: e.target.checked })}
          />
        </div>
      </Card>
    </>
  );
}
