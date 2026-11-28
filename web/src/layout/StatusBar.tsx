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

const LEVEL_TEXT: Record<string, string> = {
  idle: '空闲',
  normal: '正常',
  busy: '较忙',
  hot: '高负载',
};

export default function StatusBar({ crawling, stats, importing, isDesktop, folderName, onOpenFolder }: Props) {
  /**
   * 常驻性能指示：CPU / 内存各一个百分比，颜色跟着负载等级走。
   * 数据与「设置 → 性能」共用同一个轮询（每 3 秒，窗口不可见时不请求），
   * 这里只是让人平时就能看见「软件是不是正在吃满 CPU」，不用专门去设置页查。
   */
  const { snap } = usePerfSnapshot(3000);
  const perfTitle = snap
    ? [
        `CPU ${snap.cpu.percent}%（${snap.cpu.cores} 核 · ${LEVEL_TEXT[snap.level] || snap.level}）`,
        `内存 ${snap.mem.totalMB - snap.mem.freeMB} / ${snap.mem.totalMB} MB`,
        `服务进程 ${snap.mem.processRssMB} MB`,
        `事件循环 平均 ${snap.eventLoop.meanMs}ms / p99 ${snap.eventLoop.p99Ms}ms`,
        `后台队列：预览 ${snap.queues.preview.running} 运行 / ${snap.queues.preview.pending} 排队`,
        `缩略图 ${snap.queues.thumb.running} 运行 / ${snap.queues.thumb.pending} 排队`,
        `自动调优：${snap.autoTune ? '开' : '关'}（详情见 设置 → 性能）`,
      ].join('\n')
    : '正在读取性能数据…';

  return (
    <footer className="statusbar">
      <span>
        <i className={`dot${crawling ? ' busy' : ''}`} />
        {crawling ? i18n.t('k8a61119d') : i18n.t('k87bb5bbc')}
      </span>
      <span>总图片 {stats?.total ?? 0}</span>
      <span>收藏 {stats?.favorite ?? 0}</span>
      {importing && <span>{i18n.t('k162a4d70')}</span>}
      <span className="spacer" />
      {snap && (
        <span className="statusbar-perf" title={perfTitle}>
          <i className="dot" style={{ background: LEVEL_COLOR[snap.level] || 'var(--muted)' }} />
          CPU {snap.cpu.percent}% · 内存 {snap.mem.usedPercent}%
        </span>
      )}
      <button
        className="btn sm ghost"
        onClick={onOpenFolder}
        title={folderName ? i18n.t('k453e9f25', { p0: folderName }) : i18n.t('kdd7050b4')}
      >
        {folderName ? i18n.t('k9068f519') : i18n.t('ke13dba5b')}
      </button>
      {!isDesktop && <span>网页模式 http://localhost:3001</span>}
    </footer>
  );
}
