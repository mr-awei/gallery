import { useEffect, useMemo, useRef, useState } from 'react';
import { api, desktop, quiet } from '../../api';
import { confirmDialog } from '../../components/Dialogs';
import type { SourceInfo } from '../../api';
import type {
  AiPreset,
  AiStatus,
  Keyword,
  NetworkConfig,
  Settings as SettingsType,
} from '../../types';
import { subscribeEvents } from '../../events';
import i18n from '../../i18n';

/**
 * 设置页的状态与操作层（从 Settings.tsx 抽出）。
 *
 * Settings.tsx 之前近 960 行，一半是表单 state/加载/保存逻辑、一半是 JSX；
 * 现在渲染层只解构这里的返回值，各区块组件也用同一个 form 对象，
 * 不再靠二三十个 props 逐层透传。
 */
export type SectionKey =
  | 'general'
  | 'guide'
  | 'crawl'
  | 'ai'
  | 'wallpaper'
  | 'network'
  | 'extension'
  | 'api'
  | 'data'
  | 'tags'
  | 'shortcut'
  | 'enhance'
  | 'performance'
  | 'plugins'
  | 'market'
  | 'lan'
  | 'tasks'
  | 'models'
  | 'about';

export type SettingsForm = ReturnType<typeof useSettingsForm>;

export function useSettingsForm({
  onToast,
  onLibraryChanged,
}: {
  onToast: (msg: string, kind?: 'info' | 'error') => void;
  onLibraryChanged: () => void;
}) {
  const [section, setSection] = useState<SectionKey>('general');
  const [settings, setSettings] = useState<SettingsType | null>(null);
  // 脏标记：改动只在「保存设置」时落盘，离开页面 / 关窗口前必须提醒，否则静默丢掉
  const [dirty, setDirty] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [loadRetry, setLoadRetry] = useState(0);
  const [keywords, setKeywords] = useState<Keyword[]>([]);
  const [newKw, setNewKw] = useState('');
  const [wbLogin, setWbLogin] = useState(false);
  // 采集源列表由后端下发（唯一事实来源）；这里只缓存展示用的名字与提示
  const [sourceList, setSourceList] = useState<SourceInfo[]>([]);
  // 微博 Cookie 输入草稿：已保存的凭据不会回显（服务端脱敏），留空保存 = 保持不变
  const [wbCookieDraft, setWbCookieDraft] = useState('');
  // AI API Key 同理：password 输入框只当「填写新 Key」用，留空保存 = 保持不变
  const [aiKeyDraft, setAiKeyDraft] = useState('');
  const [importing, setImporting] = useState(false);
  const [presets, setPresets] = useState<Record<string, AiPreset>>({});
  const [models, setModels] = useState<string[]>([]);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [testing, setTesting] = useState(false);
  const [aiError, setAiError] = useState('');
  const [customModel, setCustomModel] = useState(false);
  const [customVision, setCustomVision] = useState(false);
  const [net, setNet] = useState<NetworkConfig | null>(null);
  const [netDirty, setNetDirty] = useState(false);
  const [netError, setNetError] = useState('');
  const [testingNet, setTestingNet] = useState(false);
  const [storageBusy, setStorageBusy] = useState('');
  const retryLoad = () => setLoadRetry((n) => n + 1);

  const provider = settings?.ai?.provider || '';
  const modelOptions = useMemo(
    () => Array.from(new Set([...(presets[provider]?.models || []), ...models])),
    [presets, models, provider]
  );
  const visionOptions = useMemo(
    () => Array.from(new Set([...(presets[provider]?.visionModels || []), ...models])),
    [presets, models, provider]
  );

  useEffect(() => {
    let alive = true;
    setLoadErr('');
    // 设置页面骨架依赖这份配置：失败必须显示错误+重试，不能永远转圈
    api
      .settings()
      .then((s) => {
        if (alive) setSettings(s);
      })
      .catch((err: Error) => {
        if (alive) setLoadErr(err.message || i18n.t('k7620acaa'));
      });
    api
      .keywords()
      .then((k) => {
        if (alive) setKeywords(k);
      })
      .catch((err: Error) => {
        if (alive) onToast(i18n.t('k837dd027', { p0: err.message }), 'error');
      });
    api.aiPresets().then(setPresets).catch(quiet);
    api.aiStatus().then(setAiStatus).catch(quiet);
    api
      .network()
      .then((n) => {
        if (alive) setNet(n);
        setNetDirty(false);
      })
      .catch((err: Error) => {
        if (alive) setNetError(err.message);
      });
    api
      .crawlConfig()
      .then((c) => setSourceList(c.sources.filter((s) => s.kind === 'crawl')))
      .catch(quiet);
    return () => {
      alive = false;
    };
  }, [loadRetry, onToast]);

  // 任务进度推送（本地导入）→ 订阅 job 事件（原 1.2~1.5s 轮询；sr/aiUp 订阅已迁至 settings/EnhanceSection.tsx）
  const importingRef = useRef(false);
  importingRef.current = importing;

  useEffect(() => {
    const off = subscribeEvents('job', (d) => {
      try {
        if (d?.import) {
          const st = d.import;
          setImporting(!!st.running);
          if (importingRef.current && !st.running) {
            onToast(i18n.t('ka58d5cae', { p0: st.message || '' }));
            onLibraryChanged();
          }
          importingRef.current = !!st.running;
        }
      } catch {
        /* ignore */
      }
    });
    return () => {
      off();
    };
  }, [onToast, onLibraryChanged]);

  // 有未保存改动时关窗口/刷页提醒一次。
  // 留在 hook 顶层：首次渲染 settings 为 null，若把 effect 放到渲染层的提前返回之后，
  // 数据到位后 hook 数量会变化，React 会整树报错卸载（白屏）。
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const netModeLabel = (mode?: string) =>
    ({ off: i18n.t('k6721039b'), system: i18n.t('k90c0bb9a'), http: i18n.t('kc0027e61'), https: i18n.t('ke2b46044'), socks5: i18n.t('ke1e7945d'), socks4: i18n.t('k8e887270') }[
      mode || 'off'
    ] || i18n.t('k6721039b'));

  const applyPreset = (key: string) => {
    const preset = presets[key];
    if (!preset || !settings) return;
    setCustomModel(false);
    setCustomVision(false);
    setSettings({
      ...settings,
      ai: {
        ...settings.ai,
        provider: key,
        baseUrl: preset.baseUrl,
        model: preset.models[0] || settings.ai.model,
        visionModel: preset.visionModels[0] || '',
      },
    });
    // 切预设同样是「未保存的改动」：以前绕过 patch 直接 setSettings，
    // 没有脏标记也没有 beforeunload 提醒，关掉设置页改动就丢了
    setDirty(true);
    setModels(preset.models);
  };

  const testAi = async () => {
    setTesting(true);
    setAiError('');
    try {
      const res = await api.aiTest();
      onToast(i18n.t('kb2ab9fa8', { p0: res.reply || res.model }));
      setAiStatus(await api.aiStatus());
      if (res.models?.length) setModels(res.models);
    } catch (err) {
      setAiError((err as Error).message);
      onToast(i18n.t('kf67a6c6b'));
    } finally {
      setTesting(false);
    }
  };

  const fetchModels = async () => {
    setAiError('');
    try {
      const res = await api.aiModels();
      setModels(res.models);
      setCustomModel(false);
      onToast(i18n.t('k76bf3851', { p0: res.models.length }));
    } catch (err) {
      setAiError((err as Error).message);
      onToast(i18n.t('k8c639ace'));
    }
  };

  // 以下函数原先定义在「settings 为空就提前 return」之后；hook 里没有提前返回，
  // 因此凡是读 settings 的地方都改为函数式更新 / 显式守卫。
  const patch = (p: Partial<SettingsType>) => {
    setSettings((s) => (s ? { ...s, ...p } : s));
    setDirty(true);
  };

  /** 网络配置走独立接口，但用户习惯点页面顶部「保存设置」：这里标脏并让 save 一并提交 */
  const patchNet = (updater: (prev: NetworkConfig | null) => NetworkConfig | null) => {
    setNet(updater);
    setNetDirty(true);
  };

  const scanStorageFolder = async () => {
    if (storageBusy) return;
    setStorageBusy('scan');
    try {
      const res = await api.scanFolder();
      onToast(res.ok ? i18n.t('k37161a2f', { p0: res.saved ?? 0 }) : res.message || i18n.t('k5ec14542'), res.ok ? 'info' : 'error');
      if (res.ok) onLibraryChanged();
    } catch (err) {
      onToast(i18n.t('k837dd027', { p0: (err as Error).message }), 'error');
    } finally {
      setStorageBusy('');
    }
  };

  const purgeMissingRecords = async () => {
    if (storageBusy) return;
    if (!(await confirmDialog(i18n.t('kPurgeMissingConfirm')))) return;
    setStorageBusy('purge');
    try {
      const res = await api.purgeMissing();
      onToast(i18n.t('ka3ca1c0f', { p0: res.removed }));
      onLibraryChanged();
    } catch (err) {
      onToast(i18n.t('k837dd027', { p0: (err as Error).message }), 'error');
    } finally {
      setStorageBusy('');
    }
  };

  /* 教程开关是「应用级偏好」，改完立刻落盘：用户点完这个按钮多半就直接关设置了，
     走统一保存的话很容易忘了按「保存设置」，下次启动又弹一遍反而更烦 */
  const setTourHint = async (done: boolean) => {
    try {
      const saved = await api.saveSettings({ tourDone: done });
      setSettings((s) => (s ? { ...s, ...saved } : s));
      onToast(done ? i18n.t('ka23571dc') : i18n.t('kbbd46075'));
    } catch (err) {
      onToast(i18n.t('k837dd027', { p0: (err as Error).message }), 'error');
    }
  };

  const save = async () => {
    if (!settings) return;
    // Cookie / AI Key 都是凭据（服务端已脱敏不回显），只提交输入框里的新草稿；留空 = 保持不变
    const draft = wbCookieDraft.trim();
    const aiDraft = aiKeyDraft.trim();
    const payload: SettingsType = draft
      ? { ...settings, weiboCookie: draft }
      : ({ ...settings, weiboCookie: '' } as SettingsType);
    payload.ai = aiDraft ? { ...payload.ai, apiKey: aiDraft } : { ...payload.ai, apiKey: '' };
    const prevDir = settings.storageDir;
    try {
      const saved = await api.saveSettings(payload);
      // 顶部保存也把未单独点「保存网络设置」的代理改动一起落盘，避免切页/重开后才发现没存
      if (netDirty && net) {
        const savedNet = await api.saveNetwork(net);
        setNet(savedNet);
        setNetDirty(false);
      }
      setSettings(saved);
      setDirty(false);
      if (draft) setWbCookieDraft('');
      if (aiDraft) setAiKeyDraft('');
      // 换了素材文件夹会触发后台扫描，明确告知用户，避免以为「选了目录却没反应」
      const dirChanged = (saved.storageDir || '') !== (prevDir || '');
      if (dirChanged) onLibraryChanged(); // 立即刷新图库，不用手动点刷新
      onToast(dirChanged ? i18n.t('k10f282aa') : i18n.t('k669e3a20'));
    } catch (err) {
      onToast(i18n.t('k837dd027', { p0: (err as Error).message }), 'error');
    }
  };

  /**
   * 即时保存的「按字段回填」。
   *
   * 这些动作（清 Cookie / 清 Key / 微博登录）只改一两个字段，以前却直接
   * `setSettings(saved)` 整份替换 —— 用户正在编辑但还没点保存的其它字段被静默覆盖，
   * dirty 仍是 true，再点保存又把服务端回包写回去，编辑内容就彻底没了。
   */
  const mergeSavedFields = (saved: SettingsType, keys: (keyof SettingsType)[]) => {
    setSettings((s) => {
      if (!s) return s;
      const next: SettingsType = { ...s };
      // 逐字段覆盖：字段类型各不相同，走一次 unknown 才能按键名赋值（只覆盖列出的键）
      const bag = next as unknown as Record<string, unknown>;
      const srcBag = saved as unknown as Record<string, unknown>;
      for (const k of keys) {
        if (!(k in srcBag)) continue;
        bag[k as string] = srcBag[k as string];
      }
      return next;
    });
  };

  /** 清除服务端已保存的微博 Cookie（显式指令，区别于「留空不改」） */
  const clearWeiboCookie = async () => {
    if (!(await confirmDialog(i18n.t('kClearWeiboCookieConfirm')))) return;
    try {
      const saved = await api.saveSettings({ weiboCookieClear: true });
      mergeSavedFields(saved, ['weiboCookie', 'hasWeiboCookie']);
      setWbCookieDraft('');
      onToast(i18n.t('k63793f1b'));
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  /** 清除服务端已保存的 AI API Key */
  const clearAiApiKey = async () => {
    if (!(await confirmDialog(i18n.t('kClearAiKeyConfirm')))) return;
    try {
      await api.saveSettings({ aiApiKeyClear: true });
      // 只清密钥，不动用户正在改的模型 / Base URL / 提示词
      setSettings((s) => (s ? { ...s, hasAiApiKey: false, ai: { ...s.ai, apiKey: '' } } : s));
      setAiKeyDraft('');
      onToast(i18n.t('k9d5a7ff6'));
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const toggleSource = (key: string) => {
    setSettings((s) => (s ? { ...s, sources: { ...s.sources, [key]: !s.sources[key] } } : s));
    setDirty(true);
  };

  /** 内置浏览器登录微博，自动抓取 Cookie 并保存（桌面端专属） */
  const weiboLogin = async () => {
    setWbLogin(true);
    try {
      const res = await desktop?.weiboLogin?.();
      if (res?.ok && res.cookie) {
        // 登录成功 = 用户就是要用微博图源：同一次保存里把源一并打开，
        // 否则 Cookie 明明存好了，采集页的「微博图片」还是没勾选，用户会以为登录白做了
        const saved = await api.saveSettings({
          weiboCookie: res.cookie,
          weiboUserAgent: res.ua || '',
          sources: { ...(settings?.sources || {}), weibo: true },
        });
        // 只回填登录相关的字段，别把用户正在改的采集参数一起覆盖
        mergeSavedFields(saved, ['weiboCookie', 'weiboUserAgent', 'hasWeiboCookie', 'sources']);
        setWbCookieDraft('');
        onToast(i18n.t('k6ee24734'));
      } else if (res?.msg) {
        onToast(res.msg);
      }
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setWbLogin(false);
    }
  };

  const addKeyword = async () => {
    const text = newKw.trim();
    if (!text) return;
    try {
      const res = await api.addKeyword(text);
      setKeywords(res.keywords);
      setNewKw('');
    } catch (err) {
      onToast(i18n.t('k5c67c99d', { p0: (err as Error).message }), 'error');
    }
  };

  const toggleKeyword = async (k: Keyword) => {
    try {
      const res = await api.updateKeyword(k.id, { enabled: k.enabled ? 0 : 1 });
      setKeywords(res.keywords);
    } catch (err) {
      onToast(i18n.t('k6810a0d5', { p0: (err as Error).message }), 'error');
    }
  };

  const removeKeyword = async (id: number) => {
    const kw = keywords.find((k) => k.id === id);
    if (!(await confirmDialog(i18n.t('kCrawlDelKwConfirm', { p0: kw?.text || '' })))) return;
    try {
      const res = await api.deleteKeyword(id);
      setKeywords(res.keywords);
    } catch (err) {
      onToast(i18n.t('k94229cac', { p0: (err as Error).message }), 'error');
    }
  };

  const runImport = async () => {
    setImporting(true);
    importingRef.current = true;
    try {
      await api.importLocal();
      onToast(i18n.t('k52274854'));
      // 完成时机由 job 事件推送（见上方订阅）；这里留超时兜底，防止推送断连时按钮永久锁死
      window.setTimeout(() => {
        if (importingRef.current) {
          importingRef.current = false;
          setImporting(false);
        }
      }, 15 * 60 * 1000);
    } catch (err) {
      // 失败必须立刻解锁：旧代码没有 catch，按钮一直显示「导入中」，只能等 15 分钟兜底
      importingRef.current = false;
      setImporting(false);
      onToast(i18n.t('kdfcff80b', { p0: (err as Error).message }), 'error');
    }
  };

  const clearAll = async () => {
    if (!(await confirmDialog(i18n.t('kbed43cba')))) return;
    try {
      const res = await api.clearLibrary();
      onToast(i18n.t('k33970f72', { p0: res.removed }));
      onLibraryChanged();
    } catch (err) {
      onToast(i18n.t('k329014c1', { p0: (err as Error).message }), 'error');
    }
  };

  return {
    section, setSection, settings, setSettings, dirty, setDirty,
    loadErr, retryLoad,
    keywords, setKeywords, newKw, setNewKw, wbLogin, setWbLogin,
    sourceList, setSourceList, wbCookieDraft, setWbCookieDraft,
    aiKeyDraft, setAiKeyDraft, importing, setImporting,
    presets, setPresets, models, setModels, aiStatus, setAiStatus,
    testing, setTesting, aiError, setAiError,
    customModel, setCustomModel, customVision, setCustomVision,
    net, setNet, patchNet, netDirty, setNetDirty, netError, setNetError, testingNet, setTestingNet,
    storageBusy, scanStorageFolder, purgeMissingRecords,
    provider, modelOptions, visionOptions, netModeLabel,
    applyPreset, testAi, fetchModels, patch, setTourHint, save,
    clearWeiboCookie, clearAiApiKey, toggleSource, weiboLogin,
    addKeyword, toggleKeyword, removeKeyword, runImport, clearAll,
  };
}
