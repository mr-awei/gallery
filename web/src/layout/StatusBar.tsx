/** 底部状态栏：采集状态 / 统计 / 导入进度 / 实时性能 / 打开保存目录（在文件夹里时打开当前文件夹）。 */
import type { Stats } from '../types';
import { usePerfSnapshot } from '../lib/perf-live';
import i18n from '../i18n';

interface Props {
  crawling: boolean;
  stats: Stats | null;
  importing: boolean;
  isDesktop: boolean;
  /** 当前所在文件夹名；为空表示在整库视图，按钮打开的是库根 */
  folderName?: string | null;
  onOpenFolder: () => void;
}

const LEVEL_COLOR: Record<string, string> = {
  idle: 'var(--ok)',
  normal: 'var(--muted)',
  busy: 'var(--warn)',
  hot: 'var(--err)',
};

const LEVEL_KEY: Record<string, string> = {
  idle: 'k87bb5bbc', // 空闲
  normal: 'kfd6e80f1', // 正常
  busy: 'k33be8584', // 较忙
  hot: 'kd8dd6b79', // 高负载
};

export default function StatusBar({ crawling, stats, importing, isDesktop, folderName, onOpenFolder }: Props) {
  /**
   * 常驻性能指示：CPU / 内存各一个百分比，颜色跟着负载等级走。
   * 数据与「设置 → 性能」共用同一个轮询（每 3 秒，窗口不可见时不请求），
   * 这里只是让人平时就能看见「软件是不是正在吃满 CPU」，不用专门去设置页查。
   */
  const { snap } = usePerfSnapshot(3000);
  const levelText = (level: string) => i18n.t(LEVEL_KEY[level] || level);
  const perfTitle = snap
    ? [
        i18n.t('ka87589e1', { p0: snap.cpu.percent, p1: snap.cpu.cores, p2: levelText(snap.level) }),
        i18n.t('k3a8fe1b8', { p0: snap.mem.totalMB - snap.mem.freeMB, p1: snap.mem.totalMB }),
        i18n.t('k447beb06', { p0: snap.mem.processRssMB }),
        i18n.t('ka5300ad0', { p0: snap.eventLoop.meanMs, p1: snap.eventLoop.p99Ms }),
        i18n.t('ka1e2fe93', { p0: snap.queues.preview.running, p1: snap.queues.preview.pending }),
        i18n.t('k0be47697', { p0: snap.queues.thumb.running, p1: snap.queues.thumb.pending }),
        i18n.t('k0c099ff4', {
          p0: snap.autoTune ? i18n.t('k84932056') : i18n.t('kd58a55bc'),
        }),
      ].join('\n')
    : i18n.t('kf140348a');

  return (
    <footer className="statusbar">
      <span>
        <i className={`dot${crawling ? ' busy' : ''}`} />
        {crawling ? i18n.t('k8a61119d') : i18n.t('k87bb5bbc')}
      </span>
      <span>{i18n.t('k4dc23f1e')} {stats?.total ?? 0}</span>
      <span>{i18n.t('kae336cd0')} {stats?.favorite ?? 0}</span>
      {importing && <span>{i18n.t('k162a4d70')}</span>}
      <span className="spacer" />
      {snap && (
        <span className="statusbar-perf" title={perfTitle}>
          <i className="dot" style={{ background: LEVEL_COLOR[snap.level] || 'var(--muted)' }} />
          {i18n.t('kab12a082', { p0: snap.cpu.percent, p1: snap.mem.usedPercent })}
        </span>
      )}
      <button
        className="btn sm ghost"
        onClick={onOpenFolder}
        title={folderName ? i18n.t('k453e9f25', { p0: folderName }) : i18n.t('kdd7050b4')}
      >
        {folderName ? i18n.t('k9068f519') : i18n.t('ke13dba5b')}
      </button>
      {!isDesktop && <span>{i18n.t('k9af86fe0', { p0: 'http://localhost:3001' })}</span>}
    </footer>
  );
}
