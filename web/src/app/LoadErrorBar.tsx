import { useEffect } from 'react';
import i18n from '../i18n';
import { api } from '../api';
import { IconWarning } from '../components/Icons';

/**
 * 主内容区上方的「有数据没能加载出来」错误条。
 * - 深色实底 + 红色左沿：浅色主题下不再是一块粉底浅字；
 * - 服务恢复后自动重连：开发时重启后端不用再手动点「重试」。
 */
export default function LoadErrorBar({
  error,
  onRetry,
  onClose,
}: {
  error: string;
  onRetry: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    // 只对「服务没起来」这类错误自动重连；业务错误仍交给用户手动重试
    const offline = /连不上本地服务|ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch/i.test(error);
    if (!error || !offline) return;
    const timer = window.setInterval(() => {
      void api
        .perfLive()
        .then(() => onRetry())
        .catch(() => {});
    }, 5000);
    return () => window.clearInterval(timer);
  }, [error, onRetry]);

  return (
    <div role="status" className="load-error-bar">
      <span className="load-error-icon"><IconWarning size={14} /></span>
      <span className="load-error-text">
        {i18n.t('k0dda54a3')}{error}
        <span className="load-error-hint">{i18n.t('ka4e6adde')}</span>
      </span>
      <button className="btn sm" onClick={onRetry}>
        {i18n.t('k132c5cdc')}
      </button>
      <button className="icon-btn" title={i18n.t('kb15d9127')} onClick={onClose}>
        ×
      </button>
    </div>
  );
}
