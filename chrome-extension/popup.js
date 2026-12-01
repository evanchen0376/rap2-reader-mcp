const DEFAULTS = {
  apiUrl: 'http://rap2.1000ku.cn:38080',
  loginUrl: 'http://rap2.1000ku.cn',
  syncUrl: 'http://127.0.0.1:38991',
};

const ANALYTICS_PATTERNS = [/^_ga$/i, /^_ga_/i, /^_gid$/i, /^_gat$/i, /^Hm_/i, /^_ym_/i];

const els = {
  serviceBadge: document.getElementById('service-badge'),
  browserCookies: document.getElementById('browser-cookies'),
  mcpSession: document.getElementById('mcp-session'),
  statusBox: document.getElementById('status-box'),
  syncBtn: document.getElementById('sync-btn'),
  openLoginBtn: document.getElementById('open-login-btn'),
  apiUrlInput: document.getElementById('api-url-input'),
  loginUrlInput: document.getElementById('login-url-input'),
  syncUrlInput: document.getElementById('sync-url-input'),
  saveSettingsBtn: document.getElementById('save-settings-btn'),
  resetSettingsBtn: document.getElementById('reset-settings-btn'),
};

function normalizeUrl(raw, fallback) {
  const value = (raw || '').trim().replace(/\/+$/, '');
  return value || fallback;
}

function setStatus(kind, text) {
  els.statusBox.className = `status status--${kind}`;
  els.statusBox.textContent = text;
}

function setServiceBadge(state, text) {
  els.serviceBadge.className = `badge badge--${state}`;
  els.serviceBadge.textContent = text;
}

function isAnalyticsCookie(name) {
  return ANALYTICS_PATTERNS.some((pattern) => pattern.test(name));
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return {
    apiUrl: normalizeUrl(stored.apiUrl, DEFAULTS.apiUrl),
    loginUrl: normalizeUrl(stored.loginUrl, DEFAULTS.loginUrl),
    syncUrl: normalizeUrl(stored.syncUrl, DEFAULTS.syncUrl),
  };
}

function fillInputs(settings) {
  els.apiUrlInput.value = settings.apiUrl;
  els.loginUrlInput.value = settings.loginUrl;
  els.syncUrlInput.value = settings.syncUrl;
}

async function collectRap2Cookies(apiUrl) {
  const all = await chrome.cookies.getAll({ url: apiUrl });
  const ordered = new Map();
  for (const item of all) {
    if (!item.name || isAnalyticsCookie(item.name)) continue;
    if (ordered.has(item.name)) ordered.delete(item.name);
    ordered.set(item.name, `${item.name}=${item.value}`);
  }
  const cookieNames = Array.from(ordered.keys());
  const cookieHeader = Array.from(ordered.values()).join('; ');
  return { cookieNames, cookieHeader };
}

function formatTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}

async function refreshHealth(settings) {
  try {
    const res = await fetch(`${settings.syncUrl}/health`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    setServiceBadge('ok', '同步服务在线');
    if (data.cookieNames && data.cookieNames.length > 0) {
      const accountName = data.account?.fullname || data.account?.email || '';
      const timeLabel = formatTime(data.updatedAt);
      const parts = [accountName, `键：${data.cookieNames.join(', ')}`, timeLabel].filter(Boolean);
      els.mcpSession.textContent = parts.join(' · ');
    } else {
      els.mcpSession.textContent = '尚未保存会话';
    }
    return true;
  } catch {
    setServiceBadge('err', '同步服务离线');
    els.mcpSession.textContent = '未连接本地 MCP（127.0.0.1:38991）';
    return false;
  }
}

async function refreshState() {
  const settings = await loadSettings();
  fillInputs(settings);

  try {
    const { cookieNames } = await collectRap2Cookies(settings.apiUrl);
    els.browserCookies.textContent =
      cookieNames.length > 0 ? cookieNames.join(', ') : '未检测到登录 Cookie';
  } catch (error) {
    els.browserCookies.textContent = `读取失败：${error instanceof Error ? error.message : String(error)}`;
  }

  await refreshHealth(settings);
}

async function syncNow() {
  const settings = await loadSettings();
  els.syncBtn.disabled = true;
  setStatus('info', '正在读取当前浏览器 Cookie 并向 RAP2 校验...');

  try {
    const { cookieNames, cookieHeader } = await collectRap2Cookies(settings.apiUrl);
    els.browserCookies.textContent =
      cookieNames.length > 0 ? cookieNames.join(', ') : '未检测到登录 Cookie';

    if (!cookieHeader) {
      setStatus('warn', '当前浏览器尚未检测到 RAP2 登录 Cookie，请先打开 RAP2 登录页完成登录。');
      return;
    }

    let response;
    try {
      response = await fetch(`${settings.syncUrl}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: settings.apiUrl,
          loginUrl: settings.loginUrl,
          cookie: cookieHeader,
        }),
      });
    } catch {
      setServiceBadge('err', '同步服务离线');
      setStatus(
        'error',
        '无法连接本地 MCP 同步服务（127.0.0.1:38991）。请先重启 Antigravity 加载 rap2-reader MCP，或在终端运行 npm run sync-server。',
      );
      return;
    }

    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) {
      if (response.status === 401) {
        setStatus(
          'warn',
          'RAP2 登录态已过期或未登录，请先在当前浏览器打开 RAP2 登录页登录后，再点一次同步。',
        );
      } else {
        setStatus('error', result.error || `同步失败（HTTP ${response.status}）`);
      }
      return;
    }

    const userLabel =
      result.account?.fullname ||
      result.account?.email ||
      (result.account?.id ? `ID ${result.account.id}` : '当前账号');
    setStatus(
      'success',
      `同步成功（${userLabel}，键：${(result.cookieNames || []).join(', ')}）。MCP 已热加载生效，无需重启客户端。`,
    );
    await refreshHealth(settings);
  } finally {
    els.syncBtn.disabled = false;
  }
}

els.syncBtn.addEventListener('click', () => {
  void syncNow();
});

els.openLoginBtn.addEventListener('click', async () => {
  const settings = await loadSettings();
  await chrome.tabs.create({ url: settings.loginUrl });
});

els.saveSettingsBtn.addEventListener('click', async () => {
  const next = {
    apiUrl: normalizeUrl(els.apiUrlInput.value, DEFAULTS.apiUrl),
    loginUrl: normalizeUrl(els.loginUrlInput.value, DEFAULTS.loginUrl),
    syncUrl: normalizeUrl(els.syncUrlInput.value, DEFAULTS.syncUrl),
  };
  await chrome.storage.local.set(next);
  setStatus('info', '地址设置已保存。');
  await refreshState();
});

els.resetSettingsBtn.addEventListener('click', async () => {
  await chrome.storage.local.set(DEFAULTS);
  fillInputs(DEFAULTS);
  setStatus('info', '已恢复默认地址。');
  await refreshState();
});

void refreshState();
