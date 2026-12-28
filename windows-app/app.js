/* StreamCast Windows 100% Native Desktop Application Controller (v2.0.0) */
const PLACEHOLDER_THUMB = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" fill="#101829"/><polygon points="145,70 185,90 145,110" fill="#334155"/></svg>');

const state = {
  config: { serverUrl: 'https://marumaru.tailbef534.ts.net', maxQualityHeight: 0, defaultSpeed: 1, seekSeconds: 10, autoPlayNext: true, autoSkipIntro: false, defaultSubtitles: true, offlineQuality: '720p', minimizeToTray: false, cachedUser: null, remoteTargetDeviceId: '', remoteGrantToken: '' },
  proxyBase: '',
  appVersion: '2.0.0',
  pluginConfig: null,
  watchSubtitles: [],
  pendingUpdate: null,
  user: null,
  home: null,
  selectedCategory: 'all',
  heroIdx: 0,
  heroTimer: null,
  view: 'home',
  history: [],
  // Custom Watch Player
  watchHls: null,
  watchVideoId: '',
  watchStreamSid: '',
  watchMediaReadyOnce: false,
  watchMeta: null,
  watchOpRange: null,
  watchNextCandidate: null,
  watchHeartbeatTimer: null,
  watchHudTimer: null,
  watchReplyTarget: null,
  // Watch Party (サーバー主導クロック + HLS配信セグメント計測)
  wp: {
    roomId: '',
    isHost: false,
    connected: false,
    memberCount: 0,
    hostName: '',
    myMemberId: '',
    members: [],
    serverOffsetMs: 0,
    rttMs: 0,
    offsetSamples: [],
    lastForceSeq: -1,
    lastHardSeekAt: 0,
    suppressSync: false,
    switchingVideo: false,
    pendingSync: null,
    lastAuthState: null,
    pingTimer: null,
    heartbeatTimer: null,
    nudgeTimer: null,
    suppressTimer: null,
    playerBound: false,
    clientId: ''
  },
  // Shorts
  shortsHls: null,
  shortsList: [],
  shortsIdx: 0,
  shortSeeking: false,
  // Live
  liveHls: null,
  liveId: '',
  liveChatTimer: null,
  // Search
  searchMode: 'video',
  lastSearchQuery: '',
  // Studio
  pickedFile: null,
  // Channel
  channelId: '',
  // TV Remote (Official REST /api/app/tv/*)
  remoteDeviceId: '',
  remoteDeviceName: '',
  remoteToken: '',
  // Offline & Audio dock
  offlineItems: [],
  audioVideoId: '',
  dockSeeking: false,
  // Windows TVモード (TVer/ABEMA風 2ゾーン決定論的フォーカス + WebSocket リモコン受信)
  tv: {
    active: false,
    watching: false,
    deviceId: '',
    deviceName: 'StreamCast Windows TV',
    ws: null,
    pingTimer: null,
    stateTimer: null,
    reconnTimer: null,
    pin: '------',
    tab: 'home',
    zone: 'shelf', // 'rail' | 'shelf'
    railIdx: 1,
    shelfIdx: 0,
    colIdx: 0,
    rowCols: [],
    shelves: [],
    lastDpadTs: 0,
    lastDpadDir: ''
  }
};

const $ = (id) => document.getElementById(id);

function fmtDur(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function fmtViews(v) {
  const n = Number(v) || 0;
  return n >= 10000 ? `${(n / 10000).toFixed(1)}万回視聴` : `${n.toLocaleString()}回視聴`;
}

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function proxyImgUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || s === 'null') return PLACEHOLDER_THUMB;
  if (s.startsWith('data:') || s.startsWith('file:')) return s;
  const base = (state.config.serverUrl || 'https://marumaru.tailbef534.ts.net').replace(/\/+$/, '');
  let full = s;
  if (/^https?:\/\//i.test(s)) full = s;
  else if (s.startsWith('/video/')) full = `${base}${s}`;
  else if (s.startsWith('/')) full = `${base}/video${s}`;
  else full = `${base}/video/${s}`;

  if (state.proxyBase) {
    try {
      const u = new URL(full);
      const srv = new URL(base);
      if (u.origin === srv.origin) {
        return `${state.proxyBase}${u.pathname}${u.search}`;
      }
    } catch {}
  }
  return full;
}

function resolveImg(id, raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'null') {
    if (!id) return PLACEHOLDER_THUMB;
    return proxyImgUrl(`/video/stream/${encodeURIComponent(id)}/thumbnail.jpg`);
  }
  if (/^https?:\/\//i.test(s) || s.startsWith('/')) return proxyImgUrl(s);
  const encodedFile = s.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  const sep = encodedFile.includes('?') ? '&' : '?';
  return proxyImgUrl(`/video/stream/${encodeURIComponent(id)}/${encodedFile}${sep}v=${encodeURIComponent(s)}`);
}

function imgFallbackUrl(id) {
  return id ? proxyImgUrl(`/video/stream/${encodeURIComponent(id)}/thumbnail.jpg`) : PLACEHOLDER_THUMB;
}

window.scWinImgErr = function (img, fallbackUrl) {
  if (!img) return;
  const step = Number(img.dataset.fbStep || 0);
  if (step === 0 && fallbackUrl && img.src !== fallbackUrl) {
    img.dataset.fbStep = '1';
    img.src = fallbackUrl;
    return;
  }
  img.onerror = null;
  img.src = PLACEHOLDER_THUMB;
};

function renderHomeSkeletons() {
  if ($('hero-slot')) $('hero-slot').innerHTML = '<div class="sc-skel sc-skel-hero"></div>';
  if ($('home-sections')) {
    const cards = Array.from({ length: 5 }, () => '<div class="sc-skel-card" style="width:236px;flex-shrink:0;"><div class="sc-skel sc-skel-thumb"></div><div class="sc-skel sc-skel-line"></div><div class="sc-skel sc-skel-line short"></div></div>').join('');
    $('home-sections').innerHTML = `
      <div class="section-block"><div class="sc-skel sc-skel-line" style="width:160px;height:16px;margin-bottom:12px;"></div><div class="carousel">${cards}</div></div>
      <div class="section-block"><div class="sc-skel sc-skel-line" style="width:140px;height:16px;margin-bottom:12px;"></div><div class="carousel">${cards}</div></div>
    `;
  }
}

function renderSearchSkeletons() {
  return Array.from({ length: 8 }, () => '<div class="sc-skel-card"><div class="sc-skel sc-skel-thumb"></div><div class="sc-skel sc-skel-line"></div><div class="sc-skel sc-skel-line short"></div></div>').join('');
}

function highlightQueryHtml(text, query) {
  const safe = esc(text || '');
  const tokens = String(query || '').trim().split(/[\s\u3000]+/).filter(Boolean).slice(0, 6);
  if (!tokens.length) return safe;
  const pattern = tokens.map((t) => esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  try {
    return safe.replace(new RegExp(`(${pattern})`, 'gi'), '<mark>$1</mark>');
  } catch {
    return safe;
  }
}

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

// ─── View Router ───────────────────────────────────────────────

function hideWatchMiniDock() {
  document.body.classList.remove('has-watch-mini');
}

function updateWatchMiniDock(showIfEligible = false) {
  if (!state.watchVideoId || state.view === 'watch' || state.tv.active) {
    hideWatchMiniDock();
    return;
  }
  if (!showIfEligible && !document.body.classList.contains('has-watch-mini')) return;
  const v = state.watchMeta || {};
  if ($('wmini-title')) $('wmini-title').textContent = v.title || $('watch-title').textContent || '再生中';
  const wpText = state.wp.roomId ? `Watch Party (${state.wp.memberCount || 1}人) · ` : '';
  const stateTxt = watchVid.paused ? '一時停止中' : '再生中';
  if ($('wmini-sub')) $('wmini-sub').textContent = `${wpText}${v.uploaderName ? v.uploaderName + ' · ' : ''}${stateTxt} — クリックで再生画面に戻る`;
  if ($('wmini-play-icon')) {
    $('wmini-play-icon').innerHTML = watchVid.paused
      ? '<polygon points="6,4 20,12 6,20"/>'
      : '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
  }
  const dur = Number(watchVid.duration) || 0;
  const cur = Number(watchVid.currentTime) || 0;
  if ($('wmini-prog-fill')) {
    $('wmini-prog-fill').style.width = dur > 0 ? `${Math.min(100, (cur / dur) * 100)}%` : '0%';
  }
  document.body.classList.add('has-watch-mini');
}

let pendingExternalUrl = '';
function linkifyDescriptionHtml(rawText, maxUrlLen = 52) {
  const text = String(rawText || '');
  if (!text) return '';
  const urlRe = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;
  const trimTrailRe = /[.,;:!?)\]]+$/;
  let out = '';
  let lastIdx = 0;
  let m;
  while ((m = urlRe.exec(text)) !== null) {
    if (m.index > lastIdx) out += esc(text.slice(lastIdx, m.index));
    let rawUrl = m[0];
    let trailing = '';
    while (rawUrl.length > 0) {
      const tm = rawUrl.match(trimTrailRe);
      if (!tm) break;
      const cut = tm[0];
      if (cut === ')' && (rawUrl.match(/\(/g) || []).length >= (rawUrl.match(/\)/g) || []).length) break;
      trailing = cut + trailing;
      rawUrl = rawUrl.slice(0, -cut.length);
    }
    let validHref = '';
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') validHref = u.href;
    } catch {}
    if (validHref) {
      const display = rawUrl.length > maxUrlLen ? `${rawUrl.slice(0, maxUrlLen - 1)}…` : rawUrl;
      out += `<a href="#" class="sc-ext-link" data-ext-url="${esc(validHref)}" title="${esc(validHref)}">${esc(display)}</a>`;
      if (trailing) out += esc(trailing);
    } else {
      out += esc(m[0]);
    }
    lastIdx = urlRe.lastIndex;
  }
  if (lastIdx < text.length) out += esc(text.slice(lastIdx));
  return out;
}

function openExternalLinkInterstitial(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
  } catch { return; }

  // 同一 StreamCast サーバーの動画リンクなら直接アプリ内で開く
  try {
    const srv = new URL(state.config.serverUrl || 'https://marumaru.tailbef534.ts.net');
    if (parsed.origin === srv.origin && parsed.pathname.includes('/watch.html')) {
      const vid = parsed.searchParams.get('id');
      if (vid) { openVideo(vid, ''); return; }
    }
  } catch {}

  pendingExternalUrl = parsed.href;
  if ($('ext-link-host')) $('ext-link-host').textContent = parsed.hostname;
  if ($('ext-link-url')) $('ext-link-url').textContent = parsed.href;
  showView('ext-link');
}

function showView(name, pushHistory = true) {
  if (pushHistory && state.view && state.view !== name) {
    state.history.push(state.view);
    if (state.history.length > 30) state.history.shift();
  }
  if (state.view === 'watch' && name !== 'watch') {
    const keepMini = Boolean(state.watchVideoId && !watchVid.ended && !state.tv.active && name !== 'shorts' && name !== 'live');
    if (keepMini) {
      updateWatchMiniDock(true);
    } else {
      stopWatchPlayback(false);
      hideWatchMiniDock();
    }
  }
  if (name === 'watch') hideWatchMiniDock();
  if (state.view === 'shorts' && name !== 'shorts') pauseShorts();
  if (state.view === 'live' && name !== 'live') stopLivePlayer();

  state.view = name;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  document.querySelectorAll('.nav-item[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $('btn-back').disabled = state.history.length === 0;
  $('app-main').scrollTop = 0;

  if (name === 'shorts') ensureShortsLoaded();
  if (name === 'live') loadLiveTab();
  if (name === 'offline') refreshOfflineView();
  if (name === 'library') renderLibraryView();
  if (name === 'studio') loadStudioVideos();
  if (name === 'remote') renderRemoteCastList();
  if (name === 'mypage') loadMyPage();
  if (name === 'settings') populateSettingsView();
}

// ─── Bootstrap & Home ──────────────────────────────────────────

let splashStartTime = Date.now();
function showLaunchSplash(isTv = false) {
  const el = $('launch-splash');
  if (!el) return;
  const wm = $('splash-wordmark');
  if (wm) wm.innerHTML = isTv ? 'Stream<span>TV</span>' : 'Stream<span>Cast</span>';
  splashStartTime = Date.now();
  el.style.display = 'flex';
  el.classList.remove('hidden-splash');
}
function hideLaunchSplash(minMs = 900) {
  const el = $('launch-splash');
  if (!el || el.classList.contains('hidden-splash')) return;
  const wait = Math.max(0, minMs - (Date.now() - splashStartTime));
  setTimeout(() => {
    el.classList.add('hidden-splash');
    setTimeout(() => { if (el.classList.contains('hidden-splash')) el.style.display = 'none'; }, 380);
  }, wait);
}

async function initApp() {
  setTimeout(() => hideLaunchSplash(0), 2600);
  state.proxyBase = await window.ScApp.getProxyBase();
  state.appVersion = await window.ScApp.getVersion();
  state.config = await window.ScApp.getConfig();
  state.remoteDeviceId = state.config.remoteTargetDeviceId || '';
  state.remoteToken = state.config.remoteGrantToken || '';
  if (state.config.authToken && state.config.cachedUser) {
    state.user = state.config.cachedUser;
    renderUserPill();
  }
  const verEl = $('set-app-version');
  if (verEl) verEl.textContent = `StreamCast Desktop v${state.appVersion}`;
  updateQualityBadge();
  if (window.ScPlayerPro) window.ScPlayerPro.init();
  state.offlineItems = await window.ScApp.offlineList();
  renderOfflineView();
  populateSettingsView();
  await loadBootstrapAndHome();
  if (window.ScPlayerPro) window.ScPlayerPro.syncFromServer();
  checkAppUpdates(true);

  const tvInfo = await window.ScApp.getTvDeviceInfo();
  if (tvInfo) {
    state.tv.deviceId = tvInfo.deviceId || 'wintv_default';
    state.tv.deviceName = tvInfo.deviceName || 'StreamCast Windows TV';
    if (tvInfo.startInTvMode) enterTvMode(false);
  }
  if (window.ScApp.onDeepLink) {
    window.ScApp.onDeepLink((rawUrl) => handleIncomingDeepLink(rawUrl));
  }
  if (window.ScApp.consumePendingDeepLink) {
    const pendingDl = await window.ScApp.consumePendingDeepLink();
    if (pendingDl) handleIncomingDeepLink(pendingDl);
  }
  hideLaunchSplash(950);
}

async function handleIncomingDeepLink(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return;
  let parsed;
  try { parsed = new URL(s); } catch { return; }

  if (parsed.protocol === 'streamcast:') {
    const action = (parsed.hostname || parsed.pathname.replace(/^\/+/, '')).toLowerCase();
    if (action === 'auth-done') {
      // Google ログイン完了で自動復帰した際にログイン状態を即リフレッシュ
      state.config = await window.ScApp.getConfig();
      if (state.config && state.config.cachedUser) {
        state.user = state.config.cachedUser;
        renderUserPill();
      }
      if ($('modal-login')) $('modal-login').classList.remove('open');
      await loadBootstrapAndHome();
      showToast('StreamCast アプリへ戻りました');
      return;
    }
    if (action === 'open') {
      const inner = parsed.searchParams.get('url');
      if (inner) handleIncomingDeepLink(inner);
      return;
    }
    if (action === 'watch') {
      const vid = (parsed.searchParams.get('id') || '').trim();
      const party = (parsed.searchParams.get('party') || '').trim();
      if (party) {
        await wpJoinFromInput(`${state.config.serverUrl}/video/watch.html?id=${encodeURIComponent(vid)}&party=${encodeURIComponent(party)}`);
      } else if (vid) {
        openVideo(vid, '');
      }
      return;
    }
    if (action === 'channel') {
      const cid = (parsed.searchParams.get('id') || '').trim();
      if (cid) openChannel(cid);
      return;
    }
    if (action === 'playlist') {
      const pid = (parsed.searchParams.get('id') || '').trim();
      if (pid) openSeriesModal(pid, '');
      return;
    }
    if (action === 'live') {
      const lid = (parsed.searchParams.get('id') || '').trim();
      showView('live');
      if (lid) openLiveWatch(lid, '');
      return;
    }
    if (action === 'shorts') {
      showView('shorts');
      return;
    }
    if (action === 'search') {
      const q = (parsed.searchParams.get('q') || '').trim();
      showView('search');
      if (q && $('global-search')) {
        $('global-search').value = q;
        runSearch(q);
      }
      return;
    }
    if (action === 'home' || !action) {
      showView('home');
      return;
    }
    return;
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    const p = parsed.pathname || '';
    if (p.endsWith('/watch.html')) {
      const vid = (parsed.searchParams.get('id') || '').trim();
      const party = (parsed.searchParams.get('party') || '').trim();
      if (party) await wpJoinFromInput(parsed.href);
      else if (vid) openVideo(vid, '');
    } else if (p.endsWith('/channel.html')) {
      const cid = (parsed.searchParams.get('id') || '').trim();
      if (cid) openChannel(cid);
    } else if (p.endsWith('/playlist.html')) {
      const pid = (parsed.searchParams.get('id') || '').trim();
      if (pid) openSeriesModal(pid, '');
    } else if (p.endsWith('/live.html')) {
      const lid = (parsed.searchParams.get('id') || '').trim();
      showView('live');
      if (lid) openLiveWatch(lid, '');
    } else if (p.endsWith('/shorts.html')) {
      showView('shorts');
    } else if (p.endsWith('/search.html')) {
      const q = (parsed.searchParams.get('q') || '').trim();
      showView('search');
      if (q && $('global-search')) { $('global-search').value = q; runSearch(q); }
    } else {
      showView('home');
    }
  }
}

async function checkAppUpdates(silent = true) {
  const r = await window.ScApp.checkUpdate();
  if (!r || !r.ok) {
    if (!silent) showToast((r && r.error) || '更新情報の取得に失敗しました');
    return;
  }
  if (r.hasUpdate) {
    state.pendingUpdate = r;
    const pill = $('update-pill');
    if (pill) {
      pill.textContent = `アップデート v${r.latestVersion}`;
      pill.style.display = 'inline-flex';
    }
    openUpdateModal(r);
  } else if (!silent) {
    showToast(`最新バージョン (v${r.currentVersion}) を使用中です`);
  }
}

function openUpdateModal(info) {
  if (!info) return;
  $('upd-title').textContent = `アップデート v${info.latestVersion}`;
  $('upd-body').textContent = `新しいバージョン v${info.latestVersion} が利用可能です。\n(現在: v${info.currentVersion})${info.notes ? `\n\n${info.notes}` : ''}`;
  $('upd-prog-wrap').style.display = 'none';
  $('btn-upd-now').disabled = false;
  $('modal-update').classList.add('open');
}

function updateQualityBadge() {
  const h = Number(state.config.maxQualityHeight || 0);
  const el = $('quality-pill');
  el.textContent = h > 0 ? `上限 ${h}p` : '最高画質';
  el.classList.toggle('accent', h > 0);
}

async function loadBootstrapAndHome() {
  if (!state.home) renderHomeSkeletons();
  const [bootRes, homeRes, pluginRes] = await Promise.all([
    window.ScApp.api('GET', '/api/app/bootstrap'),
    window.ScApp.api('GET', '/api/app/tv/home'),
    window.ScApp.api('GET', '/api/plugins/public-config')
  ]);

  if (pluginRes && pluginRes.ok && pluginRes.data) {
    state.pluginConfig = pluginRes.data;
    const aiSearchTab = $('tab-search-ai');
    if (aiSearchTab) {
      const canAiSearch = Boolean(state.pluginConfig.isAdmin && state.pluginConfig.gemini && state.pluginConfig.gemini.enabled && state.pluginConfig.gemini.smartSearch);
      aiSearchTab.style.display = canAiSearch ? '' : 'none';
    }
    if (typeof updateWinWatchAiUi === 'function') updateWinWatchAiUi();
  }

  if (bootRes && bootRes.ok && bootRes.data) {
    if (bootRes.data.authenticated && bootRes.data.user) {
      state.user = bootRes.data.user;
      window.ScApp.saveConfig({ cachedUser: state.user });
    } else if (!state.config.authToken) {
      state.user = null;
    }
    renderUserPill();
  }

  if (homeRes && homeRes.ok && homeRes.data) {
    state.home = homeRes.data;
    renderHome();
    renderLiveGrid();
    renderLibraryView();
  } else {
    $('home-sections').innerHTML = `<div class="panel-card" style="text-align:center;color:#94a3b8;">サーバー (${esc(state.config.serverUrl)}) に接続できません。アプリ設定から接続を確認するか、オフライン保存タブをご利用ください。</div>`;
  }
}

function renderUserPill() {
  const el = $('user-pill');
  if (state.user) {
    const img = state.user.iconUrl ? `<img class="user-avatar-sm" src="${esc(proxyImgUrl(state.user.iconUrl))}" onerror="this.style.display='none'" alt="">` : '';
    el.innerHTML = `${img}<span>${esc(state.user.display_name || state.user.username)}</span>`;
    el.classList.add('accent');
  } else {
    el.textContent = 'ログイン';
    el.classList.remove('accent');
  }
}

function renderHome() {
  const h = state.home;
  if (!h) return;
  const recommended = h.recommended || [];
  const featured = recommended.length > 0 ? recommended.slice(0, 6) : (h.featured || []);
  renderHeroSlide(featured, 0);
  clearInterval(state.heroTimer);
  if (featured.length > 1) {
    state.heroTimer = setInterval(() => {
      if (state.view === 'home') renderHeroSlide(featured, (state.heroIdx + 1) % featured.length);
    }, 7000);
  }

  const cats = [{ slug: 'all', name: 'すべて' }, ...(h.categoryRows || []).map((c) => ({ slug: c.slug, name: c.name }))];
  $('category-chips').innerHTML = cats.map((c) =>
    `<button class="chip ${state.selectedCategory === c.slug ? 'active' : ''}" data-cat="${esc(c.slug)}">${esc(c.name)}</button>`
  ).join('');
  $('category-chips').querySelectorAll('.chip').forEach((btn) => {
    btn.onclick = () => { state.selectedCategory = btn.dataset.cat; renderHome(); };
  });

  const secs = [];
  if (state.selectedCategory === 'all') {
    if ((h.liveStreams || []).length) secs.push({ title: 'ライブ配信中', items: h.liveStreams.map((l) => ({ ...l, isLive: true })) });
    if ((h.continueWatching || []).length) secs.push({ title: '続けて視聴', items: h.continueWatching });
    if (recommended.length) secs.push({ title: 'あなたへのおすすめ', items: recommended });
    if ((h.watchlist || []).length) secs.push({ title: 'マイリスト', items: h.watchlist });
    if ((h.recent || []).length) secs.push({ title: '新着タイトル', items: h.recent });
    if ((h.series || []).length) secs.push({ title: 'シリーズ・プレイリスト', items: h.series.map((s) => ({ ...s, isSeries: true })) });
    (h.categoryRows || []).forEach((cr) => { if ((cr.items || []).length) secs.push({ title: cr.name, items: cr.items }); });
  } else {
    (h.categoryRows || []).filter((c) => c.slug === state.selectedCategory).forEach((cr) => secs.push({ title: cr.name, items: cr.items }));
  }

  $('home-sections').innerHTML = secs.map((sec) => `
    <div class="section-block">
      <div class="section-head"><h2 class="section-title">${esc(sec.title)}</h2></div>
      <div class="carousel">${sec.items.map(cardHtml).join('')}</div>
    </div>
  `).join('');
  bindCards($('home-sections'));
}

function renderHeroSlide(featured, idx) {
  if (!featured.length) { $('hero-slot').innerHTML = ''; return; }
  state.heroIdx = idx % featured.length;
  const item = featured[state.heroIdx];
  const meta = ['おすすめ', String(item.category || '').toUpperCase(), item.rating, item.duration ? fmtDur(item.duration) : ''].filter(Boolean).join(' · ');
  const ctaText = (Number(item.progressSec || 0) > 10 && !item.watched) ? '▶ 続きから観る' : '▶ 今すぐ観る';
  $('hero-slot').innerHTML = `
    <div class="hero-card">
      <img class="hero-bg" src="${esc(resolveImg(item.id, item.thumbnailUrl || item.thumbnail))}" onerror="scWinImgErr(this, '${esc(imgFallbackUrl(item.id))}')" alt="">
      <div class="hero-scrim"></div>
      <div class="hero-body">
        <div class="hero-badge">${esc(meta)}</div>
        <h1 class="hero-title">${esc(item.title)}</h1>
        <p class="hero-desc">${esc(item.description || item.uploaderName || '')}</p>
        <div class="hero-actions">
          <button class="btn-primary" id="hero-play-btn">${ctaText}</button>
          <button class="btn-ghost" id="hero-wl-btn">+ マイリスト</button>
        </div>
      </div>
      <div class="hero-dots">
        ${featured.map((_, i) => `<button class="hero-dot ${i === state.heroIdx ? 'active' : ''}" data-hi="${i}"></button>`).join('')}
      </div>
    </div>
  `;
  $('hero-play-btn').onclick = () => openVideo(item.id, item.title);
  $('hero-wl-btn').onclick = async () => {
    const r = await window.ScApp.api('POST', `/api/watchlist/${encodeURIComponent(item.id)}`, {});
    const inWl = r.data && ('inWatchlist' in r.data ? r.data.inWatchlist : r.data.added);
    showToast(r.ok ? (inWl ? 'マイリストに追加しました' : 'マイリストから削除しました') : 'ログインが必要です');
  };
  $('hero-slot').querySelectorAll('.hero-dot').forEach((d) => {
    d.onclick = () => renderHeroSlide(featured, Number(d.dataset.hi));
  });
}

function cardHtml(item) {
  const thumb = item.isSeries
    ? (item.thumbnailUrl ? proxyImgUrl(item.thumbnailUrl) : resolveImg(item.firstVideoId || item.id, item.thumbnail))
    : item.isLive
      ? (item.thumbnailUrl ? proxyImgUrl(item.thumbnailUrl) : (item.thumbnail ? proxyImgUrl(`/video/uploads/live/${encodeURIComponent(item.thumbnail)}`) : PLACEHOLDER_THUMB))
      : resolveImg(item.id, item.thumbnailUrl || item.thumbnail);
  const badge = item.isLive
    ? `<span class="v-badge live">LIVE · ${item.viewerCount || 0}人</span>`
    : item.isSeries
      ? `<span class="v-badge">${item.videoCount || 0}本</span>`
      : `<span class="v-badge">${fmtDur(item.duration)}</span>`;
  const watchedPill = (!item.isLive && !item.isSeries && item.watched)
    ? `<span style="position:absolute;top:6px;left:6px;padding:2px 6px;border-radius:4px;background:rgba(7,11,20,0.82);border:1px solid rgba(52,211,153,0.35);color:#6ee7b7;font-size:10px;font-weight:700;">✓ 視聴済み</span>`
    : '';
  const prog = item.progressRatio > 0.02
    ? `<div class="v-progress"><div style="width:${Math.min(100, Math.round(item.progressRatio * 100))}%"></div></div>`
    : '';
  const meta = item.isSeries
    ? `シリーズ · ${item.seasonCount || 1}シーズン`
    : [item.uploaderName || item.uploader_name, item.isLive ? '配信中' : fmtViews(item.views)].filter(Boolean).join(' · ');
  const kind = item.isLive ? 'live' : (item.isSeries ? 'series' : 'video');
  const fbThumb = item.isSeries
    ? imgFallbackUrl(item.firstVideoId || '')
    : (item.isLive ? PLACEHOLDER_THUMB : imgFallbackUrl(item.id));
  return `
    <article class="v-card" data-kind="${kind}" data-id="${esc(item.id)}" data-title="${esc(item.title)}">
      <div class="v-thumb-box">
        <img class="v-thumb" src="${esc(thumb)}" loading="lazy" onerror="scWinImgErr(this, '${esc(fbThumb)}')" alt="">
        ${watchedPill}
        ${badge}
        ${prog}
      </div>
      <div class="v-title">${esc(item.title)}</div>
      <div class="v-meta">${esc(meta)}</div>
    </article>
  `;
}

function bindCards(root) {
  root.querySelectorAll('.v-card').forEach((el) => {
    el.onclick = () => {
      const kind = el.dataset.kind;
      const id = el.dataset.id;
      const title = el.dataset.title;
      if (kind === 'series') openSeriesModal(id, title);
      else if (kind === 'live') openLiveWatch(id, title);
      else openVideo(id, title);
    };
  });
}

// ─── Custom Built-in Video Player (Local 127.0.0.1 Stream Engine) ───

const watchVid = $('watch-video');
const watchStage = $('watch-stage');

function showWatchHudTemporarily() {
  watchStage.classList.remove('hud-hidden');
  clearTimeout(state.watchHudTimer);
  if (!watchVid.paused) {
    state.watchHudTimer = setTimeout(() => {
      if (!watchVid.paused) watchStage.classList.add('hud-hidden');
    }, 2600);
  }
}

watchStage.addEventListener('mousemove', showWatchHudTemporarily);
watchStage.addEventListener('mouseleave', () => { if (!watchVid.paused) watchStage.classList.add('hud-hidden'); });
watchVid.addEventListener('click', () => {
  if (window.ScPlayerPro && (window.ScPlayerPro.isHolding2x() || window.ScPlayerPro.isLocked())) return;
  if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); showWatchHudTemporarily(); return; }
  if (watchVid.paused) watchVid.play().catch(() => {}); else watchVid.pause();
  showWatchHudTemporarily();
});
watchVid.addEventListener('dblclick', () => {
  if (window.ScPlayerPro && window.ScPlayerPro.isLocked()) return;
  if (document.fullscreenElement) document.exitFullscreen(); else watchStage.requestFullscreen().catch(() => {});
});
let lastDesktopMsEmit = 0;

function syncDesktopMediaSessionPosition(force = false) {
  if (!('mediaSession' in navigator) || !state.watchVideoId) return;
  const now = Date.now();
  if (!force && (now - lastDesktopMsEmit) < 900) return;
  lastDesktopMsEmit = now;
  try {
    navigator.mediaSession.playbackState = watchVid.paused ? 'paused' : 'playing';
    if (typeof navigator.mediaSession.setPositionState === 'function') {
      const dur = Number(watchVid.duration);
      const pos = Number(watchVid.currentTime);
      const rate = Number(watchVid.playbackRate) || 1;
      if (Number.isFinite(dur) && dur > 0 && Number.isFinite(pos) && pos >= 0) {
        navigator.mediaSession.setPositionState({
          duration: dur,
          playbackRate: rate > 0 ? rate : 1,
          position: Math.min(dur, Math.max(0, pos))
        });
      }
    }
  } catch {}
}

function updateDesktopMediaSession(meta) {
  if (!('mediaSession' in navigator) || !meta) return;
  try {
    const artUrl = resolveImg(meta.id || state.watchVideoId, meta.thumbnailUrl || meta.thumbnail);
    navigator.mediaSession.metadata = new MediaMetadata({
      title: meta.title || 'StreamCast',
      artist: meta.uploaderName || meta.uploader_name || 'StreamCast',
      album: 'StreamCast',
      artwork: artUrl && !artUrl.startsWith('data:') ? [
        { src: artUrl, sizes: '512x288', type: 'image/jpeg' },
        { src: artUrl, sizes: '1280x720', type: 'image/jpeg' }
      ] : []
    });
    const setH = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch {} };
    setH('play', () => {
      if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
      watchVid.play().catch(() => {});
      syncDesktopMediaSessionPosition(true);
    });
    setH('pause', () => {
      if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
      watchVid.pause();
      syncDesktopMediaSessionPosition(true);
    });
    setH('seekto', (details) => {
      if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
      if (!details || typeof details.seekTime !== 'number' || !Number.isFinite(details.seekTime)) return;
      const dur = Number(watchVid.duration) || 0;
      const target = Math.max(0, dur > 0 ? Math.min(dur, details.seekTime) : details.seekTime);
      if (details.fastSeek && typeof watchVid.fastSeek === 'function') {
        try { watchVid.fastSeek(target); } catch { watchVid.currentTime = target; }
      } else {
        watchVid.currentTime = target;
      }
      syncDesktopMediaSessionPosition(true);
    });
    setH('seekbackward', (details) => {
      if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
      const off = (details && Number.isFinite(details.seekOffset)) ? details.seekOffset : Number(state.config.seekSeconds || 10);
      watchVid.currentTime = Math.max(0, (watchVid.currentTime || 0) - off);
      syncDesktopMediaSessionPosition(true);
    });
    setH('seekforward', (details) => {
      if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
      const off = (details && Number.isFinite(details.seekOffset)) ? details.seekOffset : Number(state.config.seekSeconds || 10);
      const dur = Number(watchVid.duration) || 0;
      const next = (watchVid.currentTime || 0) + off;
      watchVid.currentTime = dur > 0 ? Math.min(dur, next) : next;
      syncDesktopMediaSessionPosition(true);
    });
    setH('previoustrack', () => {
      if (isWpGuestLocked()) return;
      watchVid.currentTime = 0;
      syncDesktopMediaSessionPosition(true);
    });
    setH('nexttrack', () => {
      if (isWpGuestLocked()) return;
      if (state.watchNextCandidate && state.watchNextCandidate.id) {
        openVideo(state.watchNextCandidate.id, state.watchNextCandidate.title || '');
      }
    });
    syncDesktopMediaSessionPosition(true);
  } catch {}
}

watchVid.addEventListener('play', () => {
  $('hud-play').innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
  $('hud-center-badge').classList.remove('show');
  showWatchHudTemporarily();
  syncDesktopMediaSessionPosition(true);
  updateWatchMiniDock(false);
});
watchVid.addEventListener('pause', () => {
  $('hud-play').innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><polygon points="6,4 20,12 6,20"/></svg>';
  $('hud-center-badge').classList.add('show');
  watchStage.classList.remove('hud-hidden');
  syncDesktopMediaSessionPosition(true);
  updateWatchMiniDock(false);
});
watchVid.addEventListener('loadedmetadata', () => syncDesktopMediaSessionPosition(true));
watchVid.addEventListener('durationchange', () => syncDesktopMediaSessionPosition(true));
watchVid.addEventListener('seeked', () => syncDesktopMediaSessionPosition(true));
watchVid.addEventListener('ratechange', () => syncDesktopMediaSessionPosition(true));
watchVid.addEventListener('timeupdate', () => {
  const cur = watchVid.currentTime || 0;
  const dur = watchVid.duration || 0;
  $('hud-time').textContent = `${fmtDur(cur)} / ${fmtDur(dur)}`;
  if (dur > 0) {
    const pct = `${Math.min(100, (cur / dur) * 100)}%`;
    $('hud-seek-played').style.width = pct;
    if ($('wmini-prog-fill')) $('wmini-prog-fill').style.width = pct;
    if (watchVid.buffered.length > 0) {
      const bufEnd = watchVid.buffered.end(watchVid.buffered.length - 1);
      $('hud-seek-buf').style.width = `${Math.min(100, (bufEnd / dur) * 100)}%`;
    }
  }
  syncDesktopMediaSessionPosition(false);
});

$('hud-seek-wrap').addEventListener('click', (e) => {
  if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
  const rect = e.currentTarget.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  if (watchVid.duration > 0) watchVid.currentTime = ratio * watchVid.duration;
});
$('hud-play').onclick = () => {
  if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
  if (watchVid.paused) watchVid.play().catch(() => {}); else watchVid.pause();
};
$('hud-back10').onclick = () => {
  if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
  watchVid.currentTime = Math.max(0, watchVid.currentTime - Number(state.config.seekSeconds || 10));
};
$('hud-fwd10').onclick = () => {
  if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
  watchVid.currentTime += Number(state.config.seekSeconds || 10);
};
$('hud-mute').onclick = () => { watchVid.muted = !watchVid.muted; $('hud-mute').classList.toggle('active', watchVid.muted); };
$('hud-vol').oninput = (e) => { watchVid.volume = Number(e.target.value); watchVid.muted = watchVid.volume === 0; $('hud-mute').classList.toggle('active', watchVid.muted); };
function triggerDesktopMiniPiP() {
  const go = () => {
    if (!document.body.classList.contains('mini-mode') && state.watchVideoId && state.view !== 'watch') {
      showView('watch', false);
    }
    window.ScApp.toggleMini();
  };
  if (document.fullscreenElement && document.exitFullscreen) {
    document.exitFullscreen().catch(() => {}).finally(() => setTimeout(go, 40));
  } else {
    go();
  }
}
$('hud-mini').onclick = () => triggerDesktopMiniPiP();
$('hud-fs').onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else watchStage.requestFullscreen().catch(() => {}); };

function stopWatchPlayback(clearSrc = true) {
  clearInterval(state.watchHeartbeatTimer);
  watchVid.pause();
  if (state.watchHls) { state.watchHls.destroy(); state.watchHls = null; }
  if (clearSrc) { watchVid.removeAttribute('src'); watchVid.load(); }
}

let wpGuardPendingPlay = null;
function maybePromptWpSwitchGuard(targetVideoId, onLeaveAndPlay, opts = {}) {
  if (!state.wp.roomId || opts.fromParty || opts.bypassPartyGuard) return false;
  if (targetVideoId && targetVideoId === state.watchVideoId && !opts.isOffline) {
    if (state.view !== 'watch') showView('watch');
    return true;
  }
  // ゲスト(操作権限なし)はどこから別動画を選んでも必ず警告。ホストもホーム等から別動画を選ぶ時は誤退出防止で確認。
  if (!state.wp.isHost || state.view !== 'watch' || opts.isOffline) {
    const modal = $('modal-wp-guard');
    if (!modal) return false;
    const curTitle = (state.watchMeta && state.watchMeta.title) || $('watch-title').textContent || '視聴中の動画';
    $('wpg-title').textContent = !state.wp.isHost
      ? 'ウォッチパーティーに参加中です（操作権限なし）'
      : 'ウォッチパーティーに参加中です';
    $('wpg-msg').textContent = !state.wp.isHost
      ? `現在「${curTitle}」を同時視聴中です。別の動画を再生するにはウォッチパーティーから退出する必要があります。どうしますか？`
      : `現在「${curTitle}」を同時視聴中です。別の動画を再生するとウォッチパーティーから退出します。どうしますか？`;
    wpGuardPendingPlay = onLeaveAndPlay;
    modal.classList.add('open');
    return true;
  }
  return false;
}

async function openVideo(videoId, hintTitle = '', opts = {}) {
  if (maybePromptWpSwitchGuard(videoId, () => openVideo(videoId, hintTitle, { ...opts, bypassPartyGuard: true }), opts)) {
    return;
  }
  showView('watch');
  stopWatchPlayback(true);
  state.watchVideoId = videoId;
  state.watchStreamSid = '';
  state.watchMediaReadyOnce = false;
  state.watchOpRange = null;
  if (state.wp.roomId) state.wp.switchingVideo = true;
  $('btn-op-skip').classList.remove('show');
  $('watch-title').textContent = hintTitle || '読み込み中...';
  $('watch-sub').textContent = '';
  $('watch-desc').style.display = 'none';
  $('watch-comments-list').innerHTML = '';
  $('watch-related-list').innerHTML = '';
  $('hud-seek-played').style.width = '0%';
  $('hud-seek-buf').style.width = '0%';

  const res = await window.ScApp.api('POST', `/api/app/videos/${encodeURIComponent(videoId)}/playback-bundle`, { deviceId: winGetDeviceId() });
  if (!res || !res.ok || !res.data || !res.data.playback) {
    state.wp.switchingVideo = false;
    showToast((res && res.data && res.data.error) || '動画の読み込みに失敗しました');
    return;
  }

  const bundle = res.data;
  const v = bundle.video;
  const pb = bundle.playback;
  state.watchMeta = v;
  state.watchNextCandidate = bundle.nextEpisode && bundle.nextEpisode.id ? bundle.nextEpisode : null;

  // サーバー側 HLS セグメント配信トラッキング用の streamSid を抽出して Watch Party へ紐付け
  let extractedSid = String(pb.streamSid || '').trim();
  if (!extractedSid && pb.hlsMasterUrl) {
    try {
      const stParam = new URL(pb.hlsMasterUrl).searchParams.get('st') || '';
      if (stParam.includes('.')) extractedSid = stParam.split('.')[0];
    } catch {}
  }
  state.watchStreamSid = extractedSid;
  if (extractedSid) wpBindStreamSid(extractedSid);

  // ローカル 127.0.0.1 ストリームプロキシへ切替 (Sec-Fetch-Site問題を根本解消!)
  const proxiedMasterUrl = await window.ScApp.prepareStreamProxy(pb.headers || {}, pb.hlsMasterUrl);
  window.ScApp.audioStop();

  $('watch-title').textContent = v.title || hintTitle;
  $('watch-sub').textContent = [v.uploaderName, fmtViews(v.views), fmtDur(v.duration)].filter(Boolean).join(' · ');
  $('watch-sub').onclick = () => { if (v.uploaderId) openChannel(v.uploaderId); };
  updateDesktopMediaSession(v);
  const aiNoteEl = $('watch-ai-note');
  if (v.description && v.description.trim()) {
    const rawDesc = String(v.description);
    const hasLegacyAi = rawDesc.includes('AI によって自動生成されました') || rawDesc.includes('--- AI による自動要約 ---');
    const cleanDesc = rawDesc
      .replace(/^\s*---\s*AI\s*による自動要約\s*---\s*$/gm, '')
      .replace(/^\s*※この要約(?:・チャプター)?は\s*AI\s*によって自動生成されました。\s*$/gm, '')
      .replace(/^\s*チャプター:\s*(?:\n\s*)+(?=\d{1,2}:\d{2}|$)/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    $('watch-desc').innerHTML = linkifyDescriptionHtml(cleanDesc, 52);
    $('watch-desc').style.display = cleanDesc ? 'block' : 'none';
    if (aiNoteEl) aiNoteEl.style.display = (Number(v.ai_generated) === 1 || hasLegacyAi) ? 'block' : 'none';
  } else {
    if (aiNoteEl) aiNoteEl.style.display = 'none';
  }

  const op = (bundle.chapters || []).find((c) => c.kind === 'op');
  if (op) state.watchOpRange = [Number(op.start_sec) || 0, Number(op.end_sec) || 0];

  // フレーム同期カスタム字幕・チャプター・OP/EDスキップを Pro プレイヤーへ連携
  watchVid.querySelectorAll('track').forEach((t) => t.remove());
  const subs = bundle.subtitles || [];
  state.watchSubtitles = subs;
  const proxiedSubUrls = [];
  for (let i = 0; i < subs.length; i++) {
    proxiedSubUrls.push(await window.ScApp.proxyUrl(subs[i].url));
  }
  if (window.ScPlayerPro) await window.ScPlayerPro.onLoadedBundle(bundle, proxiedSubUrls);
  if (typeof resetWinWatchAiOutputs === 'function') resetWinWatchAiOutputs();
  if (typeof updateWinWatchAiUi === 'function') updateWinWatchAiUi();

  watchVid.onended = () => {
    if (window.ScPlayerPro) window.ScPlayerPro.onVideoEnded();
  };

  const isPartyGuestLoad = Boolean(opts.fromParty || (state.wp.roomId && !state.wp.isHost));
  const finishPartyLoad = () => {
    state.watchMediaReadyOnce = true;
    state.wp.switchingVideo = false;
    if (state.wp.roomId) {
      if (state.wp.isHost && !opts.fromParty) {
        wpEmitSync('video_change', true, {
          videoId,
          playing: !watchVid.paused,
          currentTime: watchVid.currentTime || 0,
          playbackRate: watchVid.playbackRate || 1
        });
      } else if (!state.wp.isHost && state.wp.pendingSync) {
        const pending = state.wp.pendingSync;
        state.wp.pendingSync = null;
        wpApplyRemoteSync(pending);
      }
    }
  };

  const targetStartSec = Number(opts.startSec || 0);
  if (window.Hls && Hls.isSupported()) {
    const hls = new Hls({ lowLatencyMode: false, maxBufferLength: 30, enableWorker: true });
    state.watchHls = hls;
    hls.loadSource(proxiedMasterUrl);
    hls.attachMedia(watchVid);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      applyDesktopQualityCap(hls);
      if (!isPartyGuestLoad) {
        if (targetStartSec > 0) watchVid.currentTime = targetStartSec;
        else if (bundle.resumePositionSec > 3) watchVid.currentTime = bundle.resumePositionSec;
      }
      watchVid.playbackRate = Number(state.config.defaultSpeed || 1);
      if (!isPartyGuestLoad) {
        watchVid.play().catch(() => {});
      }
      finishPartyLoad();
    });
    hls.on(Hls.Events.ERROR, (_ev, data) => {
      if (data && data.fatal) {
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      }
    });
  } else {
    watchVid.src = proxiedMasterUrl;
    if (!isPartyGuestLoad) watchVid.play().catch(() => {});
    finishPartyLoad();
  }

  clearInterval(state.watchHeartbeatTimer);
  let tick = 0;
  state.watchHeartbeatTimer = setInterval(() => {
    if (!state.watchVideoId) return;
    const cur = watchVid.currentTime || 0;
    if (state.view === 'watch' && window.ScPlayerPro) window.ScPlayerPro.onTick1s(cur);
    tick++;
    if (tick % 10 === 0 && !watchVid.paused && cur > 3) {
      window.ScApp.api('POST', `/api/app/videos/${encodeURIComponent(videoId)}/heartbeat`, {
        position: cur,
        duration: watchVid.duration || 0,
        isPartyGuest: Boolean(state.wp.roomId && !state.wp.isHost)
      });
    }
  }, 1000);

  loadWatchComments(videoId);
  loadWatchRelated(videoId);
}

function applyDesktopQualityCap(hls) {
  if (!hls || !hls.levels || !hls.levels.length) return;
  const maxH = Number(state.config.maxQualityHeight || 0);
  if (maxH <= 0) { hls.autoLevelCapping = -1; return; }
  let best = -1;
  hls.levels.forEach((lv, i) => { if ((lv.height || 0) <= maxH) best = i; });
  hls.autoLevelCapping = best;
}

async function openOfflineVideo(videoId, opts = {}) {
  if (maybePromptWpSwitchGuard(videoId, () => openOfflineVideo(videoId, { bypassPartyGuard: true }), { ...opts, isOffline: true })) {
    return;
  }
  const paths = await window.ScApp.offlineGetPaths(videoId);
  if (!paths || !paths.videoUrl) { showToast('オフライン動画ファイルが見つかりません'); return; }
  showView('watch');
  stopWatchPlayback(true);
  state.watchVideoId = videoId;
  state.watchMeta = {
    id: videoId, title: (paths.item && paths.item.title) || videoId,
    uploaderName: (paths.item && paths.item.uploaderName) || '', thumbnailUrl: paths.thumbUrl || '',
    duration: (paths.item && paths.item.durationSec) || 0
  };
  window.ScApp.audioStop();
  $('watch-title').textContent = state.watchMeta.title;
  $('watch-sub').textContent = `${state.watchMeta.uploaderName} · オフライン再生 (${(paths.item && paths.item.quality) || ''})`;
  updateDesktopMediaSession(state.watchMeta);
  $('watch-desc').style.display = 'none';
  $('watch-comments-list').innerHTML = `<div style="color:#64748b;font-size:12px;">オフライン再生中</div>`;
  $('watch-related-list').innerHTML = '';

  watchVid.querySelectorAll('track').forEach((t) => t.remove());
  if (window.ScPlayerPro) await window.ScPlayerPro.onLoadedOfflineSubs(paths.subtitles || []);
  watchVid.src = paths.videoUrl;
  watchVid.playbackRate = Number(state.config.defaultSpeed || 1);
  watchVid.play().catch(() => {});
}

function setWatchReplyTarget(target) {
  state.watchReplyTarget = target || null;
  const box = $('watch-reply-indicator');
  const lbl = $('watch-reply-label');
  const inp = $('watch-comment-input');
  if (!box || !lbl || !inp) return;
  if (target) {
    lbl.textContent = `@${target.authorName} に返信中`;
    box.style.display = 'flex';
    if (target.isReply && target.authorName) {
      const prefix = `@${target.authorName} `;
      if (!inp.value.startsWith(prefix)) inp.value = prefix + inp.value.replace(/^@\S+\s+/, '');
    }
    inp.focus();
  } else {
    box.style.display = 'none';
    lbl.textContent = '';
  }
}

async function loadWatchComments(videoId) {
  const res = await window.ScApp.api('GET', `/api/videos/${encodeURIComponent(videoId)}/comments?sort=top`);
  const list = Array.isArray(res && res.data) ? res.data : [];
  $('watch-comments-title').textContent = `コメント (${list.length})`;
  const container = $('watch-comments-list');
  if (!list.length) {
    container.innerHTML = `<div style="color:#64748b;font-size:12.5px;">まだコメントはありません</div>`;
    return;
  }
  const topLevel = list.filter((c) => !c.parent_id || Number(c.parent_id) === 0);
  const repliesMap = new Map();
  list.filter((c) => Number(c.parent_id) > 0).forEach((r) => {
    const pid = Number(r.parent_id);
    if (!repliesMap.has(pid)) repliesMap.set(pid, []);
    repliesMap.get(pid).push(r);
  });
  const myId = Number(state.user && (state.user.id || state.user.userId)) || 0;
  const myRole = String((state.user && state.user.role) || '');
  const isVideoOwner = Boolean(myId && state.watchMeta && Number(state.watchMeta.uploaderId) === myId);

  const renderOne = (c, isReply, threadId) => {
    const author = c.user_display_name || c.username || '匿名';
    const isAuthor = Boolean(myId && Number(c.user_id) === myId);
    const canDelete = isAuthor || isVideoOwner || myRole === 'admin';
    const children = isReply ? [] : (repliesMap.get(Number(c.id)) || []);
    return `
      <div class="${isReply ? 'comment-reply-item' : 'comment-item'}" data-cid="${c.id}">
        <div>
          <span class="comment-author">${esc(author)}</span>
          <span class="comment-date">${esc(String(c.created_at || '').slice(0, 16))}</span>
        </div>
        <div class="comment-text" id="wcmt-text-${c.id}">${esc(c.content)}</div>
        <div class="comment-actions">
          <button type="button" class="comment-act-btn btn-cmt-reply" data-thread="${threadId}" data-cid="${c.id}" data-author="${esc(author)}" data-isreply="${isReply ? '1' : '0'}">返信</button>
          ${isAuthor ? `<button type="button" class="comment-act-btn btn-cmt-edit" data-cid="${c.id}">編集</button>` : ''}
          ${canDelete ? `<button type="button" class="comment-act-btn danger btn-cmt-del" data-cid="${c.id}">削除</button>` : ''}
        </div>
        ${!isReply && children.length ? `<div class="comment-replies">${children.map((r) => renderOne(r, true, Number(c.id))).join('')}</div>` : ''}
      </div>`;
  };

  container.innerHTML = topLevel.map((c) => renderOne(c, false, Number(c.id))).join('');

  container.querySelectorAll('.btn-cmt-reply').forEach((b) => {
    b.onclick = () => {
      setWatchReplyTarget({
        parentId: Number(b.dataset.thread),
        replyToId: Number(b.dataset.cid),
        authorName: b.dataset.author || '',
        isReply: b.dataset.isreply === '1'
      });
    };
  });
  container.querySelectorAll('.btn-cmt-edit').forEach((b) => {
    b.onclick = () => {
      const cid = Number(b.dataset.cid);
      const txtEl = $(`wcmt-text-${cid}`);
      if (!txtEl || txtEl.querySelector('.comment-edit-wrap')) return;
      const curText = txtEl.textContent || '';
      txtEl.innerHTML = `
        <div class="comment-edit-wrap">
          <input type="text" class="comment-edit-input" value="${esc(curText)}">
          <button type="button" class="btn-primary btn-cmt-save" style="height:32px;padding:0 12px;font-size:12px;">保存</button>
          <button type="button" class="btn-ghost btn-cmt-cancel" style="height:32px;padding:0 10px;font-size:12px;">取消</button>
        </div>`;
      const edInp = txtEl.querySelector('.comment-edit-input');
      edInp.focus();
      txtEl.querySelector('.btn-cmt-cancel').onclick = () => { txtEl.textContent = curText; };
      const doSave = async () => {
        const next = edInp.value.trim();
        if (!next) return;
        const r = await window.ScApp.api('PUT', `/api/comments/${cid}`, { content: next });
        if (r && r.ok) { loadWatchComments(videoId); showToast('コメントを編集しました'); }
        else showToast((r && r.data && r.data.error) || '編集に失敗しました');
      };
      txtEl.querySelector('.btn-cmt-save').onclick = doSave;
      edInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSave(); });
    };
  });
  container.querySelectorAll('.btn-cmt-del').forEach((b) => {
    b.onclick = async () => {
      const cid = Number(b.dataset.cid);
      if (!confirm('このコメントを削除しますか？')) return;
      const r = await window.ScApp.api('DELETE', `/api/comments/${cid}`);
      if (r && r.ok) { loadWatchComments(videoId); showToast('コメントを削除しました'); }
      else showToast((r && r.data && r.data.error) || '削除に失敗しました');
    };
  });
}

async function loadWatchRelated(videoId) {
  const res = await window.ScApp.api('GET', `/api/videos/${encodeURIComponent(videoId)}/recommendations?limit=15`);
  const raw = res && res.data;
  const items = Array.isArray(raw) ? raw : (raw && (raw.items || raw.videos)) || [];
  $('watch-related-list').innerHTML = items.filter((x) => x.id !== videoId).map((x) => `
    <div class="rel-item" data-id="${esc(x.id)}" data-title="${esc(x.title)}">
      <img class="rel-thumb" src="${esc(resolveImg(x.id, x.thumbnailUrl || x.thumbnail))}" onerror="scWinImgErr(this, '${esc(imgFallbackUrl(x.id))}')" alt="">
      <div class="rel-info">
        <div class="rel-title">${esc(x.title)}</div>
        <div class="rel-meta">${esc([x.uploaderName || x.uploader_name, fmtDur(x.duration), fmtViews(x.views)].filter(Boolean).join(' · '))}</div>
      </div>
    </div>
  `).join('');
  $('watch-related-list').querySelectorAll('.rel-item').forEach((el) => {
    el.onclick = () => {
      openVideo(el.dataset.id, el.dataset.title);
    };
  });
}

// ─── Native Shorts View (Local Stream Engine Proxy) ────────────

async function loadMoreDesktopShorts() {
  if (state.shortsLoadingMore) return;
  state.shortsLoadingMore = true;
  try {
    const recent = state.shortsList.slice(-8).map((x) => x.id).join(',');
    const res = await window.ScApp.api('GET', `/api/shorts?limit=25&exclude=${encodeURIComponent(recent)}&r=${Date.now()}`);
    const raw = res && res.data;
    const more = Array.isArray(raw) ? raw : (raw && (raw.items || raw.videos)) || [];
    if (more.length) state.shortsList.push(...more);
  } catch (_) {
  } finally {
    state.shortsLoadingMore = false;
  }
}

async function ensureShortsLoaded() {
  if (!state.shortsList.length) {
    const res = await window.ScApp.api('GET', `/api/shorts?limit=25&r=${Date.now()}`);
    const raw = res && res.data;
    state.shortsList = Array.isArray(raw) ? raw : (raw && (raw.items || raw.videos)) || [];
    state.shortsIdx = 0;
  }
  if (state.shortsList.length) playShortAt(state.shortsIdx);
}

function pauseShorts() { $('short-video').pause(); }

async function playShortAt(idx) {
  if (!state.shortsList.length) return;
  if (idx >= state.shortsList.length - 4) loadMoreDesktopShorts();
  state.shortsIdx = ((idx % state.shortsList.length) + state.shortsList.length) % state.shortsList.length;
  const item = state.shortsList[state.shortsIdx];
  $('short-uploader').textContent = item.uploaderName || item.uploader_name || 'StreamCast';
  $('short-title').textContent = item.title || '';

  const res = await window.ScApp.api('POST', `/api/app/videos/${encodeURIComponent(item.id)}/playback-bundle`, { deviceId: winGetDeviceId() });
  if (!res || !res.ok || !res.data || !res.data.playback) return;
  const pb = res.data.playback;
  const proxiedMaster = await window.ScApp.prepareStreamProxy(pb.headers || {}, pb.hlsMasterUrl);
  window.ScApp.audioStop();

  const vid = $('short-video');
  vid.loop = true;
  vid.muted = false;
  try { vid.volume = 1.0; } catch (_) {}
  vid.onended = () => { try { vid.currentTime = 0; vid.play().catch(() => {}); } catch (_) {} };
  if (state.shortsHls) { state.shortsHls.destroy(); state.shortsHls = null; }
  if (window.Hls && Hls.isSupported()) {
    const hls = new Hls({ enableWorker: true });
    state.shortsHls = hls;
    hls.loadSource(proxiedMaster);
    hls.attachMedia(vid);
    hls.on(Hls.Events.MANIFEST_PARSED, () => { applyDesktopQualityCap(hls); vid.muted = false; vid.play().catch(() => {}); });
  } else {
    vid.src = proxiedMaster; vid.play().catch(() => {});
  }
  loadShortComments(item.id);
}

async function loadShortComments(videoId) {
  const res = await window.ScApp.api('GET', `/api/videos/${encodeURIComponent(videoId)}/comments?sort=top`);
  const list = Array.isArray(res && res.data) ? res.data : [];
  $('short-comments-title').textContent = `コメント (${list.length})`;
  $('short-comments-list').innerHTML = list.length
    ? list.map((c) => `<div class="comment-item"><div><span class="comment-author">${esc(c.user_display_name || c.username)}</span></div><div class="comment-text">${esc(c.content)}</div></div>`).join('')
    : `<div style="color:#64748b;font-size:12px;">まだコメントはありません</div>`;
}

// ─── Native Live (視聴・ライブチャット・OBS設定) ──────────────

async function loadLiveTab() {
  renderLiveGrid();
  const r = await window.ScApp.api('GET', '/api/live/active');
  if (r.ok && Array.isArray(r.data)) {
    $('live-grid').innerHTML = r.data.length
      ? r.data.map((l) => cardHtml({ ...l, isLive: true, thumbnailUrl: l.thumbnail ? `${state.config.serverUrl}/video/uploads/live/${encodeURIComponent(l.thumbnail)}` : '' })).join('')
      : `<div style="color:#94a3b8;padding:24px 0;">現在配信中のライブはありません</div>`;
    bindCards($('live-grid'));
  }
}

function renderLiveGrid() {
  const lives = (state.home && state.home.liveStreams) || [];
  $('live-grid').innerHTML = lives.length
    ? lives.map((l) => cardHtml({ ...l, isLive: true })).join('')
    : `<div style="color:#94a3b8;padding:24px 0;">現在配信中のライブはありません</div>`;
  bindCards($('live-grid'));
}

async function openLiveWatch(liveId, title) {
  showView('live');
  state.liveId = liveId;
  $('live-player-wrap').style.display = 'block';
  $('live-watch-title').textContent = title || 'ライブ配信';
  const r = await window.ScApp.api('GET', `/api/live/${encodeURIComponent(liveId)}`);
  if (r.ok && r.data) {
    $('live-watch-title').textContent = r.data.title || title;
    $('live-watch-meta').textContent = `${r.data.uploader_name || ''} · ${r.data.viewer_count || 0}人視聴中`;
    const hlsUrl = r.data.hls_url || `${state.config.serverUrl}/video/live_hls/${encodeURIComponent(liveId)}/index.m3u8`;
    const proxied = await window.ScApp.proxyUrl(hlsUrl);
    const lv = $('live-video');
    if (state.liveHls) { state.liveHls.destroy(); state.liveHls = null; }
    if (window.Hls && Hls.isSupported()) {
      const hls = new Hls({ lowLatencyMode: true });
      state.liveHls = hls;
      hls.loadSource(proxied);
      hls.attachMedia(lv);
      hls.on(Hls.Events.MANIFEST_PARSED, () => lv.play().catch(() => {}));
    } else { lv.src = proxied; lv.play().catch(() => {}); }
  }
  loadLiveChat();
  clearInterval(state.liveChatTimer);
  state.liveChatTimer = setInterval(loadLiveChat, 3500);
}

function stopLivePlayer() {
  clearInterval(state.liveChatTimer);
  $('live-video').pause();
  if (state.liveHls) { state.liveHls.destroy(); state.liveHls = null; }
  $('live-player-wrap').style.display = 'none';
  state.liveId = '';
}

async function loadLiveChat() {
  if (!state.liveId) return;
  const r = await window.ScApp.api('GET', `/api/live/${encodeURIComponent(state.liveId)}/chat`);
  const list = Array.isArray(r && r.data) ? r.data : [];
  $('live-chat-msgs').innerHTML = list.map((m) =>
    `<div style="font-size:12.5px;"><strong style="color:var(--accent);">${esc(m.username || '視聴者')}</strong>: ${esc(m.message || m.content)}</div>`
  ).join('');
  $('live-chat-msgs').scrollTop = $('live-chat-msgs').scrollHeight;
}

async function loadObsConfig() {
  const r = await window.ScApp.api('GET', '/api/live/my-stream');
  if (!r.ok || !r.data) { showToast('ログインが必要です'); return; }
  const host = new URL(state.config.serverUrl).hostname;
  $('obs-rtmp-url').value = r.data.rtmp_url || `rtmp://${host}:1935/live`;
  $('obs-stream-key').value = r.data.stream_key || '';
  $('obs-title').value = r.data.title || '';
  $('obs-desc').value = r.data.description || '';
}

// ─── Native Channel View ───────────────────────────────────────

async function openChannel(channelId) {
  state.channelId = channelId;
  showView('channel');
  $('ch-name').textContent = '読み込み中...';
  $('ch-videos-grid').innerHTML = '';
  const [chRes, vidRes] = await Promise.all([
    window.ScApp.api('GET', `/api/channels/${encodeURIComponent(channelId)}`),
    window.ScApp.api('GET', `/api/channels/${encodeURIComponent(channelId)}/videos`)
  ]);
  if (chRes.ok && chRes.data) {
    const ch = chRes.data;
    $('ch-name').textContent = ch.display_name || ch.username || 'チャンネル';
    $('ch-meta').textContent = `登録者 ${ch.subscriber_count || 0}人 · 動画 ${ch.video_count || 0}本`;
    if (ch.icon) $('ch-avatar').src = proxyImgUrl(`/video/uploads/users/${encodeURIComponent(ch.icon)}`);
    else if (ch.iconUrl) $('ch-avatar').src = proxyImgUrl(ch.iconUrl);
    $('btn-ch-sub').textContent = ch.is_subscribed ? '登録済み' : 'チャンネル登録';
  }
  const vids = Array.isArray(vidRes && vidRes.data) ? vidRes.data : [];
  $('ch-videos-grid').innerHTML = vids.length ? vids.map(cardHtml).join('') : `<div style="color:var(--dim);">動画がありません</div>`;
  bindCards($('ch-videos-grid'));
}

// ─── Native Offline, Library, Series, Search ───────────────────

async function refreshOfflineView() {
  state.offlineItems = await window.ScApp.offlineList();
  renderOfflineView();
}

function renderOfflineView() {
  const items = state.offlineItems || [];
  const totalBytes = items.reduce((a, b) => a + (Number(b.sizeBytes) || 0), 0);
  const mb = totalBytes / (1024 * 1024);
  $('offline-summary').textContent = `${items.length}件 · ${mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`}`;
  if (!items.length) {
    $('offline-grid').innerHTML = `<div style="color:#8a9bb5;padding:24px 0;">保存済みの動画はありません。動画再生画面の「オフライン保存」からダウンロードできます。</div>`;
    return;
  }
  $('offline-grid').innerHTML = items.map((it) => {
    const itemMb = (Number(it.sizeBytes) || 0) / (1024 * 1024);
    const sz = itemMb >= 1024 ? `${(itemMb / 1024).toFixed(2)} GB` : `${itemMb.toFixed(1)} MB`;
    const st = it.status === 'downloading' ? `保存中 ${it.progress || 0}%`
      : (it.status === 'error' ? `エラー: ${it.error || ''}` : `${it.quality || ''} · ${sz}`);
    const ready = it.status === 'done';
    return `
      <div class="panel-card" style="margin:0;padding:12px;display:flex;flex-direction:column;gap:8px;">
        <div style="font-size:13.5px;font-weight:700;color:#fff;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">${esc(it.title)}</div>
        <div style="font-size:11.5px;color:var(--dim);">${esc(it.uploaderName || 'StreamCast')} · ${esc(st)}</div>
        ${it.status === 'downloading' ? `<div style="height:4px;background:#1e2d48;border-radius:99px;overflow:hidden;"><div style="width:${it.progress || 0}%;height:100%;background:var(--accent);"></div></div>` : ''}
        <div style="display:flex;gap:6px;margin-top:auto;">
          <button class="btn-primary off-play-vid" data-id="${esc(it.videoId)}" style="height:32px;padding:0 12px;font-size:12px;" ${ready ? '' : 'disabled'}>動画再生</button>
          <button class="btn-ghost off-play-aud" data-id="${esc(it.videoId)}" data-title="${esc(it.title)}" data-artist="${esc(it.uploaderName || '')}" style="height:32px;padding:0 10px;font-size:12px;" ${ready ? '' : 'disabled'}>音声BG</button>
          <button class="btn-ghost off-del" data-id="${esc(it.videoId)}" style="height:32px;padding:0 10px;font-size:12px;color:#f87171;">削除</button>
        </div>
      </div>`;
  }).join('');
  $('offline-grid').querySelectorAll('.off-play-vid').forEach((b) => { b.onclick = () => openOfflineVideo(b.dataset.id); });
  $('offline-grid').querySelectorAll('.off-play-aud').forEach((b) => {
    b.onclick = async () => {
      const r = await window.ScApp.startBgAudio({ videoId: b.dataset.id, title: b.dataset.title, artist: b.dataset.artist, positionSec: 0 });
      showToast(r && r.ok ? 'オフライン音声 (audio.m4a) を再生中' : '音声ファイルが見つかりません');
    };
  });
  $('offline-grid').querySelectorAll('.off-del').forEach((b) => {
    b.onclick = async () => { await window.ScApp.offlineDelete(b.dataset.id); refreshOfflineView(); showToast('削除しました'); };
  });
}

function renderLibraryView() {
  const h = state.home;
  if (!h) return;
  const secs = [
    { title: '続けて視聴', items: h.continueWatching || [] },
    { title: 'マイリスト', items: h.watchlist || [] },
    { title: 'シリーズ・プレイリスト', items: (h.series || []).map((s) => ({ ...s, isSeries: true })) }
  ].filter((s) => s.items.length > 0);
  $('library-sections').innerHTML = secs.length
    ? secs.map((sec) => `<div class="section-block"><div class="section-head"><h2 class="section-title">${esc(sec.title)}</h2></div><div class="video-grid">${sec.items.map(cardHtml).join('')}</div></div>`).join('')
    : `<div style="color:#94a3b8;padding:24px;">ログインすると視聴履歴やマイリストが表示されます</div>`;
  bindCards($('library-sections'));
}

async function openSeriesModal(seriesId, title) {
  $('series-modal-title').textContent = title || 'シリーズ';
  $('series-seasons').innerHTML = '';
  $('series-episodes').innerHTML = `<div style="color:#94a3b8;">読み込み中...</div>`;
  $('modal-series').classList.add('open');

  const res = await window.ScApp.api('GET', `/api/app/playlists/${encodeURIComponent(seriesId)}/details`);
  if (!res || !res.ok || !res.data) { $('series-episodes').innerHTML = `<div style="color:#ef4444;">読み込みに失敗しました</div>`; return; }
  const seasons = res.data.seasons || [];
  const renderSeason = (idx) => {
    $('series-seasons').innerHTML = seasons.map((s, i) =>
      `<button class="chip ${i === idx ? 'active' : ''}" data-si="${i}">${esc(s.title || `シーズン ${s.seasonNumber || i + 1}`)}</button>`
    ).join('');
    $('series-seasons').querySelectorAll('.chip').forEach((b) => { b.onclick = () => renderSeason(Number(b.dataset.si)); });
    const eps = (seasons[idx] && seasons[idx].episodes) || [];
    $('series-episodes').innerHTML = eps.map((ep) => `
      <div class="rel-item" data-id="${esc(ep.id)}" data-title="${esc(ep.title)}">
        <img class="rel-thumb" src="${esc(resolveImg(ep.id, ep.thumbnailUrl || ep.thumbnail))}" onerror="scWinImgErr(this, '${esc(imgFallbackUrl(ep.id))}')" alt="">
        <div class="rel-info"><div class="rel-title">${esc(ep.title)}</div><div class="rel-meta">${fmtDur(ep.duration)}</div></div>
      </div>`).join('');
    $('series-episodes').querySelectorAll('.rel-item').forEach((el) => {
      el.onclick = () => { $('modal-series').classList.remove('open'); openVideo(el.dataset.id, el.dataset.title); };
    });
  };
  if (seasons.length) renderSeason(0);
}

async function runSearch(query) {
  const q = String(query || '').trim();
  if (!q) return;
  state.lastSearchQuery = q;
  showView('search');
  const modeLabel = state.searchMode === 'transcript' ? '字幕セリフ' : (state.searchMode === 'ai' ? 'AI スマート' : '動画');
  $('search-heading').textContent = `「${q}」の${modeLabel}検索結果`;
  if ($('search-count-badge')) $('search-count-badge').textContent = '検索中...';
  const grid = $('search-grid');
  grid.className = 'video-grid';
  grid.innerHTML = renderSearchSkeletons();

  if (state.searchMode === 'transcript') {
    const res = await window.ScApp.api('GET', `/api/search/transcript?q=${encodeURIComponent(q)}`);
    const items = Array.isArray(res && res.data) ? res.data : [];
    if ($('search-count-badge')) $('search-count-badge').textContent = `${items.length}件ヒット`;
    if (!items.length) {
      grid.innerHTML = `<div style="color:#94a3b8;grid-column:1/-1;padding:12px 0;">字幕セリフに一致する動画がありませんでした（Whisper字幕・字幕ファイル付き動画が対象です）</div>`;
      return;
    }
    grid.className = 'transcript-list';
    grid.innerHTML = items.map((r) => {
      const vid = r.video_id || r.id || '';
      const title = r.video_title || r.title || '無題';
      const sec = Math.max(0, Number(r.start_sec || 0));
      const thumb = resolveImg(vid, r.thumbnail);
      const fb = imgFallbackUrl(vid);
      const metaParts = [r.uploader_name, r.duration ? fmtDur(r.duration) : '', r.views ? fmtViews(r.views) : ''].filter(Boolean).join(' · ');
      return `
        <article class="transcript-card" data-vid="${esc(vid)}" data-title="${esc(title)}" data-sec="${sec}">
          <div class="transcript-thumb-wrap">
            <img src="${esc(thumb)}" loading="lazy" onerror="scWinImgErr(this, '${esc(fb)}')" alt="">
            <span class="transcript-ts-pill">${fmtDur(sec)}</span>
          </div>
          <div class="transcript-body">
            <div class="transcript-title">${esc(title)}</div>
            <div class="transcript-quote">${highlightQueryHtml(r.text || '', q)}</div>
            <div class="transcript-meta">${esc(metaParts || 'クリックして該当シーンから再生')}</div>
          </div>
        </article>`;
    }).join('');
    grid.querySelectorAll('.transcript-card').forEach((el) => {
      el.onclick = () => openVideo(el.dataset.vid, el.dataset.title, { startSec: Number(el.dataset.sec || 0) });
    });
    return;
  }

  if (state.searchMode === 'ai') {
    const res = await window.ScApp.api('POST', '/api/plugins/gemini/smart-search', { query: q });
    const d = res && res.data;
    const items = (d && Array.isArray(d.results)) ? d.results : [];
    if ($('search-count-badge')) $('search-count-badge').textContent = res && res.ok ? `${items.length}件` : 'エラー';
    if (!res || !res.ok) {
      grid.innerHTML = `<div style="color:#f87171;grid-column:1/-1;">${esc((d && d.error) || 'AI スマート検索に失敗しました')}</div>`;
      return;
    }
    grid.innerHTML = items.length ? items.map(cardHtml).join('') : `<div style="color:#94a3b8;grid-column:1/-1;">該当する動画がありませんでした</div>`;
    bindCards(grid);
    return;
  }

  const res = await window.ScApp.api('GET', `/api/search?type=video&q=${encodeURIComponent(q)}`);
  const d = res && res.data;
  const items = Array.isArray(d) ? d : ((d && (d.videos || d.results || d.items)) || []);
  if ($('search-count-badge')) $('search-count-badge').textContent = `${items.length}件`;
  grid.innerHTML = items.length ? items.map(cardHtml).join('') : `<div style="color:#94a3b8;grid-column:1/-1;">該当する動画がありませんでした</div>`;
  bindCards(grid);
}

// ─── 管理者限定 Gemini AI ツール (Watch画面: 質問・ハイライト・コメント要約・英語→日本語字幕翻訳) ───

function findWinTranslatableSub(targetLang = 'ja') {
  const subs = Array.isArray(state.watchSubtitles) ? state.watchSubtitles : [];
  if (!subs.length) return null;
  const tl = String(targetLang || 'ja').toLowerCase();
  const isTarget = (s) => {
    const lang = String(s.lang || '').toLowerCase();
    const fn = String(s.filename || '').toLowerCase();
    return lang === tl || lang.startsWith(tl + '-') || lang.startsWith(tl + '_') || fn.startsWith(tl + '.') || fn.startsWith(tl + '_') || fn.startsWith(tl + '-');
  };
  const nonTarget = subs.filter((s) => !isTarget(s));
  if (!nonTarget.length) return null;
  if (tl === 'ja') {
    const en = nonTarget.find((s) => /^en(\b|[-_])/i.test(String(s.lang || '')) || /^en[._-]/i.test(String(s.filename || '')));
    if (en) return en;
  }
  return nonTarget[0];
}

function resetWinWatchAiOutputs() {
  if ($('watch-ai-highlights-box')) { $('watch-ai-highlights-box').style.display = 'none'; $('watch-ai-highlights-box').innerHTML = ''; }
  if ($('watch-ai-qa-answer')) { $('watch-ai-qa-answer').style.display = 'none'; $('watch-ai-qa-answer').textContent = ''; }
  if ($('watch-ai-comment-box')) { $('watch-ai-comment-box').style.display = 'none'; $('watch-ai-comment-box').innerHTML = ''; }
}

function updateWinWatchAiUi() {
  const cfg = state.pluginConfig;
  const g = (cfg && cfg.gemini && cfg.gemini.enabled) ? cfg.gemini : null;
  const en = Boolean(g && g.enabled);
  const showQa = Boolean(en && g.watchQa);
  const showHl = Boolean(en && g.highlights);
  const showCSum = Boolean(en && g.commentSummary);
  const srcSub = (en && g.subTranslate) ? findWinTranslatableSub('ja') : null;
  const showSubTr = Boolean(srcSub && state.watchVideoId);

  const panel = $('watch-ai-panel');
  if (panel) panel.style.display = (showQa || showHl || showSubTr) ? 'flex' : 'none';
  if ($('watch-ai-qa-row')) $('watch-ai-qa-row').style.display = showQa ? 'flex' : 'none';
  document.querySelectorAll('[data-ai-preset]').forEach((b) => { b.style.display = showQa ? '' : 'none'; });
  if ($('btn-win-ai-highlights')) $('btn-win-ai-highlights').style.display = showHl ? '' : 'none';
  if ($('btn-win-ai-comment-sum')) $('btn-win-ai-comment-sum').style.display = showCSum ? '' : 'none';
  const subBtn = $('btn-win-ai-sub-ja');
  if (subBtn) {
    subBtn.style.display = showSubTr ? '' : 'none';
    if (showSubTr) {
      const hasJaAi = (state.watchSubtitles || []).some((s) => String(s.filename || '').toLowerCase() === 'ja_gemini.vtt');
      const isEn = /^en(\b|[-_])/i.test(String(srcSub.lang || '')) || /^en[._-]/i.test(String(srcSub.filename || ''));
      subBtn.textContent = hasJaAi ? '日本語字幕を再翻訳 (AI)' : (isEn ? '英語字幕を日本語に翻訳 (AI)' : '外国語字幕を日本語に翻訳 (AI)');
    }
  }
}

async function runWinAiQa(customQuestion) {
  const vid = state.watchVideoId;
  const inp = $('watch-ai-qa-input');
  const q = String(customQuestion !== undefined ? customQuestion : (inp && inp.value) || '').trim();
  if (!vid || !q) return;
  if (inp && customQuestion !== undefined) inp.value = q;
  const btn = $('watch-ai-qa-btn');
  const out = $('watch-ai-qa-answer');
  if (btn) { btn.disabled = true; btn.textContent = '回答中...'; }
  if (out) { out.style.display = 'block'; out.textContent = 'AI が回答を生成しています...'; }
  const r = await window.ScApp.api('POST', `/api/plugins/gemini/ask-video/${encodeURIComponent(vid)}`, { question: q });
  if (btn) { btn.disabled = false; btn.textContent = 'AI質問'; }
  if (r && r.ok && r.data) {
    if (out) out.textContent = r.data.answer || '回答を取得できませんでした';
  } else {
    if (out) out.textContent = (r && r.data && r.data.error) || 'AI 質問に失敗しました';
  }
}

async function runWinAiHighlights() {
  const vid = state.watchVideoId;
  if (!vid) return;
  const btn = $('btn-win-ai-highlights');
  const box = $('watch-ai-highlights-box');
  if (btn) { btn.disabled = true; btn.textContent = '抽出中...'; }
  if (box) { box.style.display = 'flex'; box.textContent = 'AI が見どころを抽出しています...'; }
  const r = await window.ScApp.api('POST', `/api/plugins/gemini/highlights/${encodeURIComponent(vid)}`, {});
  if (btn) { btn.disabled = false; btn.textContent = 'AI ハイライト'; }
  if (!r || !r.ok || !r.data) {
    if (box) box.textContent = (r && r.data && r.data.error) || 'ハイライト抽出に失敗しました';
    return;
  }
  const rawList = Array.isArray(r.data.highlights) ? r.data.highlights : [];
  const isOpEdHl = (t) => {
    const s = String(t || '').trim();
    return /^(?:オープニング|エンディング|イントロ|アウトロ|主題歌|opテーマ|edテーマ|次回予告)(?:[\s・\-:：(（\[【].*)?$/i.test(s)
      || /^(?:[\(（\[【]?(?:op|ed|opening|ending|intro|outro)[\)）\]】]?)(?:[\s\-–—:：・]+(?:theme|song|credits?|sequence|title|オープニング|エンディング)?)?$/i.test(s);
  };
  const list = rawList.filter((h) => !isOpEdHl(h && h.title));
  if (!list.length) {
    if (box) box.textContent = 'ハイライトが見つかりませんでした';
    return;
  }
  if (box) {
    box.style.display = 'flex';
    const itemsHtml = list.map((h) =>
      `<button type="button" class="ai-hl-item" data-hl-sec="${Number(h.timeSec) || 0}"><span class="ai-hl-ts">${fmtDur(Number(h.timeSec) || 0)}</span><span style="min-width:0;flex:1;"><strong style="display:block;font-size:12.5px;color:#fff;">${esc(h.title || '')}</strong>${h.reason ? `<span style="display:block;color:#94a3b8;font-size:11.5px;margin-top:2px;">${esc(h.reason)}</span>` : ''}</span></button>`
    ).join('');
    box.innerHTML = `<div style="font-weight:700;color:#38bdf8;font-size:12px;">AI 見どころハイライト</div>${itemsHtml}`;
    box.querySelectorAll('.ai-hl-item').forEach((el) => {
      el.onclick = () => {
        if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
        watchVid.currentTime = Number(el.dataset.hlSec || 0);
        if (watchVid.paused) watchVid.play().catch(() => {});
      };
    });
  }
}

async function runWinAiCommentSummary() {
  const vid = state.watchVideoId;
  if (!vid) return;
  const btn = $('btn-win-ai-comment-sum');
  const box = $('watch-ai-comment-box');
  if (btn) { btn.disabled = true; btn.textContent = '要約中...'; }
  if (box) { box.style.display = 'block'; box.textContent = 'コメントを AI で要約しています...'; }
  const r = await window.ScApp.api('POST', `/api/plugins/gemini/summarize-comments/${encodeURIComponent(vid)}`, {});
  if (btn) { btn.disabled = false; btn.textContent = 'AI 要約'; }
  if (r && r.ok && r.data) {
    if (box) box.textContent = r.data.summary || '要約できるコメントがありません';
  } else {
    if (box) box.textContent = (r && r.data && r.data.error) || 'コメント要約に失敗しました';
  }
}

async function runWinAiTranslateSubJa() {
  const vid = state.watchVideoId;
  const srcSub = findWinTranslatableSub('ja');
  if (!vid || !srcSub) { showToast('翻訳元の英語・外国語字幕がありません'); return; }
  const btn = $('btn-win-ai-sub-ja');
  if (btn) { btn.disabled = true; btn.textContent = '日本語へ翻訳中...'; }
  const r = await window.ScApp.api('POST', `/api/plugins/gemini/translate-subtitle/${encodeURIComponent(vid)}`, {
    targetLang: 'ja',
    sourceFile: srcSub.filename
  });
  if (btn) btn.disabled = false;
  if (!r || !r.ok || !r.data) {
    updateWinWatchAiUi();
    showToast((r && r.data && r.data.error) || '字幕翻訳に失敗しました');
    return;
  }
  const filename = r.data.filename || 'ja_gemini.vtt';
  const rawUrl = `/video/stream/${encodeURIComponent(vid)}/subtitles/${encodeURIComponent(filename)}?v=${Date.now()}`;
  const proxiedUrl = await window.ScApp.proxyUrl(rawUrl);
  const track = { filename, lang: 'ja', label: '日本語 (AI翻訳)', url: proxiedUrl };
  state.watchSubtitles = [...(state.watchSubtitles || []).filter((s) => s.filename !== filename), track];
  if (window.ScPlayerPro && typeof window.ScPlayerPro.addAndSelectSubtitle === 'function') {
    await window.ScPlayerPro.addAndSelectSubtitle(track);
  }
  updateWinWatchAiUi();
  showToast(`日本語字幕を作成しました (${r.data.cueCount || 0}行)`);
}

if ($('watch-ai-qa-btn')) $('watch-ai-qa-btn').onclick = () => runWinAiQa();
if ($('watch-ai-qa-input')) $('watch-ai-qa-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') runWinAiQa(); });
document.querySelectorAll('[data-ai-preset]').forEach((b) => { b.onclick = () => runWinAiQa(b.dataset.aiPreset); });
if ($('btn-win-ai-highlights')) $('btn-win-ai-highlights').onclick = () => runWinAiHighlights();
if ($('btn-win-ai-comment-sum')) $('btn-win-ai-comment-sum').onclick = () => runWinAiCommentSummary();
if ($('btn-win-ai-sub-ja')) $('btn-win-ai-sub-ja').onclick = () => runWinAiTranslateSubJa();

// ─── Native Studio (マイ動画管理・編集・削除・アップロード) ────

async function loadStudioVideos() {
  if (!state.user) {
    $('studio-videos-list').innerHTML = `<div class="panel-card" style="color:var(--dim);">Studio 管理機能を利用するにはログインしてください。</div>`;
    return;
  }
  $('studio-videos-list').innerHTML = `<div style="color:var(--dim);">読み込み中...</div>`;
  const r = await window.ScApp.api('GET', '/api/my-videos');
  const list = Array.isArray(r && r.data) ? r.data : [];
  if (!list.length) {
    $('studio-videos-list').innerHTML = `<div class="panel-card" style="color:var(--dim);">アップロードした動画はまだありません。</div>`;
    return;
  }
  $('studio-videos-list').innerHTML = list.map((v) => `
    <div class="studio-row">
      <img class="studio-thumb" src="${esc(resolveImg(v.id, v.thumbnail))}" onerror="scWinImgErr(this, '${esc(imgFallbackUrl(v.id))}')" alt="">
      <div style="flex:1;min-width:0;">
        <div style="font-weight:700;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(v.title)}</div>
        <div style="font-size:11.5px;color:var(--dim);margin-top:3px;">${esc(v.status || 'ready')} · ${esc(v.visibility || 'public')} · ${fmtViews(v.views)} · ${fmtDur(v.duration)}</div>
      </div>
      <button class="btn-ghost st-play" data-id="${esc(v.id)}" data-title="${esc(v.title)}" style="height:32px;padding:0 12px;font-size:12px;">再生</button>
      <button class="btn-ghost st-edit" data-id="${esc(v.id)}" data-title="${esc(v.title)}" data-desc="${esc(v.description || '')}" data-vis="${esc(v.visibility || 'public')}" data-cat="${esc(v.category || 'movie')}" style="height:32px;padding:0 12px;font-size:12px;">編集</button>
      <button class="btn-ghost st-del" data-id="${esc(v.id)}" style="height:32px;padding:0 12px;font-size:12px;color:#f87171;">削除</button>
    </div>
  `).join('');
  $('studio-videos-list').querySelectorAll('.st-play').forEach((b) => { b.onclick = () => openVideo(b.dataset.id, b.dataset.title); });
  $('studio-videos-list').querySelectorAll('.st-edit').forEach((b) => {
    b.onclick = () => {
      $('ed-id').value = b.dataset.id;
      $('ed-title').value = b.dataset.title;
      $('ed-desc').value = b.dataset.desc;
      $('ed-vis').value = b.dataset.vis;
      $('ed-cat').value = b.dataset.cat;
      $('modal-edit-video').classList.add('open');
    };
  });
  $('studio-videos-list').querySelectorAll('.st-del').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('この動画を完全に削除しますか？')) return;
      const dr = await window.ScApp.api('DELETE', `/api/videos/${encodeURIComponent(b.dataset.id)}`);
      showToast(dr.ok ? '動画を削除しました' : '削除に失敗しました');
      loadStudioVideos();
    };
  });
}

// ─── Native TV Remote (Official REST /api/app/tv/*) ───────────

async function connectTvRemote() {
  const pin = $('remote-pin').value.trim();
  if (!/^\d{4,8}$/.test(pin)) { showToast('TV画面の6桁PINを入力してください'); return; }
  $('remote-status').textContent = '接続中...';
  const r = await window.ScApp.api('POST', '/api/app/tv/pair', { pin });
  if (r.ok && r.data) {
    const dev = r.data.device || {};
    state.remoteDeviceId = dev.deviceId || r.data.deviceId || '';
    state.remoteDeviceName = dev.name || 'StreamCast TV';
    state.remoteToken = r.data.remoteToken || '';
    await window.ScApp.saveConfig({ remoteTargetDeviceId: state.remoteDeviceId, remoteGrantToken: state.remoteToken });
    $('remote-status').textContent = `接続中: ${state.remoteDeviceName}`;
    showToast(`${state.remoteDeviceName} に接続しました`);
  } else {
    $('remote-status').textContent = (r.data && r.data.error) || '接続に失敗しました';
    showToast((r.data && r.data.error) || 'PIN接続に失敗しました');
  }
}

async function sendTvRemoteCmd(cmd) {
  if (!state.remoteDeviceId) {
    showToast('先にTVの6桁PINで接続してください');
    return;
  }
  const map = {
    dpad_up: { action: 'dpad', value: 'up' },
    dpad_down: { action: 'dpad', value: 'down' },
    dpad_left: { action: 'dpad', value: 'left' },
    dpad_right: { action: 'dpad', value: 'right' },
    dpad_ok: { action: 'dpad', value: 'select' },
    back: { action: 'dpad', value: 'back' },
    home: { action: 'dpad', value: 'home' },
    play_pause: { action: 'toggle_play' },
    mute: { action: 'toggle_mute' },
    seek_back: { action: 'seek_delta', value: -10 },
    seek_fwd: { action: 'seek_delta', value: 10 }
  };
  const payload = map[cmd] || { action: cmd };
  const hdrs = state.remoteToken ? { 'X-Remote-Token': state.remoteToken } : {};
  const r = await window.ScApp.api('POST', `/api/app/tv/${encodeURIComponent(state.remoteDeviceId)}/command`, payload, hdrs);
  if (!r.ok) showToast('コマンド送信失敗: PINで再接続してください');
}

async function renderRemoteCastList() {
  if (state.remoteDeviceId) {
    $('remote-status').textContent = `接続中: ${state.remoteDeviceName || state.remoteDeviceId}`;
  } else {
    const dr = await window.ScApp.api('GET', '/api/app/tv/devices');
    const devs = Array.isArray(dr.data) ? dr.data : ((dr.data && dr.data.devices) || []);
    if (devs.length > 0) {
      state.remoteDeviceId = devs[0].deviceId || devs[0].id || '';
      state.remoteDeviceName = devs[0].name || 'StreamCast TV';
      $('remote-status').textContent = `検出済み: ${state.remoteDeviceName}`;
    }
  }
  const items = (state.home && state.home.recent) || [];
  $('remote-cast-list').innerHTML = items.slice(0, 12).map((v) => `
    <div class="v-card rc-cast-item" data-id="${esc(v.id)}" data-title="${esc(v.title)}">
      <div class="v-thumb-box"><img class="v-thumb" src="${esc(resolveImg(v.id, v.thumbnailUrl || v.thumbnail))}" onerror="scWinImgErr(this, '${esc(imgFallbackUrl(v.id))}')" alt=""><span class="v-badge">TVへ送信</span></div>
      <div class="v-title">${esc(v.title)}</div>
    </div>
  `).join('');
  $('remote-cast-list').querySelectorAll('.rc-cast-item').forEach((el) => {
    el.onclick = async () => {
      if (!state.remoteDeviceId) { showToast('先にTVと接続してください'); return; }
      const hdrs = state.remoteToken ? { 'X-Remote-Token': state.remoteToken } : {};
      const r = await window.ScApp.api('POST', `/api/app/tv/${encodeURIComponent(state.remoteDeviceId)}/cast`, { videoId: el.dataset.id, startSec: 0 }, hdrs);
      showToast(r.ok ? `TVへ送信: ${el.dataset.title}` : 'TVキャストに失敗しました');
    };
  });
}

// ─── Native MyPage & Embedded Settings ─────────────────────────

async function loadMyPage() {
  if (!state.user) {
    $('mp-name').textContent = 'ゲスト';
    $('mp-sub').textContent = 'ログインするとプロフィール・履歴・投稿機能が使えます';
    $('btn-mp-auth').textContent = 'ログイン';
    $('mp-edit-card').style.display = 'none';
    $('mp-pass-card').style.display = 'none';
    return;
  }
  $('mp-name').textContent = state.user.display_name || state.user.username;
  $('mp-sub').textContent = `@${state.user.username} · ${state.user.role === 'admin' ? '管理者' : 'メンバー'}`;
  refreshMyPageBiometricUi();
  $('btn-mp-auth').textContent = 'ログアウト';
  $('mp-edit-card').style.display = 'block';
  $('mp-pass-card').style.display = 'block';
  const r = await window.ScApp.api('GET', '/api/users/me');
  if (r.ok && r.data) {
    $('mp-display-name').value = r.data.display_name || '';
    $('mp-bio').value = r.data.bio || '';
  }
}

function populateSettingsView() {
  const c = state.config;
  $('set-server-url').value = c.serverUrl || '';
  $('set-max-q').value = String(c.maxQualityHeight || 0);
  $('set-speed').value = String(c.defaultSpeed || 1);
  $('set-seek').value = String(c.seekSeconds || 10);
  $('set-offline-q').value = c.offlineQuality || '720p';
  $('set-auto-next').checked = c.autoPlayNext !== false;
  $('set-auto-skip').checked = Boolean(c.autoSkipIntro);
  $('set-def-sub').checked = c.defaultSubtitles !== false;
  $('set-start-tv').checked = Boolean(c.startInTvMode);
  $('set-tray').checked = c.minimizeToTray !== false;
}

// ─── Event Wiring ──────────────────────────────────────────────

$('btn-sidebar').onclick = () => document.body.classList.toggle('collapsed');
$('brand-home').onclick = () => showView('home');
$('btn-back').onclick = () => { const prev = state.history.pop(); if (prev) showView(prev, false); };
$('btn-refresh').onclick = () => loadBootstrapAndHome();
$('btn-mini').onclick = () => triggerDesktopMiniPiP();
$('btn-settings').onclick = () => showView('settings');
$('quality-pill').onclick = () => showView('settings');
$('btn-offline-settings').onclick = () => showView('settings');
$('win-min').onclick = () => window.ScApp.winMinimize();
$('win-max').onclick = () => window.ScApp.winToggleMax();
$('win-close').onclick = () => window.ScApp.winClose();

document.querySelectorAll('.nav-item[data-view]').forEach((b) => { b.onclick = () => showView(b.dataset.view); });
$('global-search').addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch($('global-search').value); });

// Sub-tabs
document.querySelectorAll('.sub-tab[data-livetab]').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.sub-tab[data-livetab]').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    const t = b.dataset.livetab;
    $('live-tab-browse').style.display = t === 'browse' ? 'block' : 'none';
    $('live-tab-broadcast').style.display = t === 'broadcast' ? 'block' : 'none';
    if (t === 'broadcast') loadObsConfig();
  };
});
document.querySelectorAll('.sub-tab[data-studiotab]').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.sub-tab[data-studiotab]').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    const t = b.dataset.studiotab;
    $('studio-tab-videos').style.display = t === 'videos' ? 'block' : 'none';
    $('studio-tab-upload').style.display = t === 'upload' ? 'block' : 'none';
    $('studio-tab-url').style.display = t === 'url' ? 'block' : 'none';
    if (t === 'videos') loadStudioVideos();
  };
});
document.querySelectorAll('.sub-tab[data-searchmode]').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.sub-tab[data-searchmode]').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    state.searchMode = b.dataset.searchmode;
    if (state.lastSearchQuery) runSearch(state.lastSearchQuery);
  };
});

// Login & Logout
async function refreshMyPageBiometricUi() {
  const stEl = $('mp-bio-status');
  const delBtn = $('btn-mp-bio-del');
  const regBtn = $('btn-mp-bio-reg');
  if (!stEl || !window.ScApp.authBioStatus) return;
  const st = await window.ScApp.authBioStatus();
  if (st && st.registered) {
    stEl.textContent = `登録済み (${st.username ? '@' + st.username : 'このPC'})`;
    if (delBtn) delBtn.style.display = 'inline-flex';
    if (regBtn) regBtn.textContent = '再登録';
  } else {
    stEl.textContent = '未登録（顔認証・指紋・PINでワンクリックログイン可能）';
    if (delBtn) delBtn.style.display = 'none';
    if (regBtn) regBtn.textContent = 'Windows Hello を登録';
  }
}

async function finishDesktopLoginSuccess() {
  $('modal-login').classList.remove('open');
  $('login-pass').value = ''; $('login-totp').value = '';
  state.config = await window.ScApp.getConfig();
  showToast('ログインしました');
  await loadBootstrapAndHome();
  if (state.view === 'mypage') { loadMyPage(); refreshMyPageBiometricUi(); }
  if (state.view === 'studio') loadStudioVideos();
  if (state.tv.active) {
    connectTvReceiverWs();
    buildTvShelves(state.tv.tab);
  }
}

async function openLoginModal() {
  $('login-err').textContent = '';
  $('modal-login').classList.add('open');
  $('login-user').focus();
  try {
    const bioSt = await window.ScApp.authBioStatus();
    if ($('btn-login-bio')) {
      $('btn-login-bio').style.display = (bioSt && bioSt.registered) ? 'inline-flex' : 'none';
      if (bioSt && bioSt.username) $('btn-login-bio').textContent = `Windows Hello でログイン (@${bioSt.username})`;
    }
    const pRes = await window.ScApp.api('GET', '/api/auth/providers');
    if ($('btn-login-google')) {
      $('btn-login-google').style.display = (pRes && pRes.ok && pRes.data && pRes.data.googleEnabled) ? 'inline-flex' : 'none';
    }
  } catch {}
}

if ($('btn-login-bio')) $('btn-login-bio').onclick = async () => {
  $('login-err').textContent = 'Windows Hello で本人確認中...';
  $('btn-login-bio').disabled = true;
  try {
    const r = await window.ScApp.authBioLogin();
    if (r && r.ok) await finishDesktopLoginSuccess();
    else $('login-err').textContent = (r && r.error) || 'Windows Hello ログインに失敗しました';
  } finally {
    $('btn-login-bio').disabled = false;
  }
};

if ($('btn-login-google')) $('btn-login-google').onclick = async () => {
  $('login-err').textContent = 'ブラウザで Google ログインを完了してください...';
  $('btn-login-google').disabled = true;
  try {
    const r = await window.ScApp.authGoogleLogin();
    if (r && r.ok) await finishDesktopLoginSuccess();
    else $('login-err').textContent = (r && r.error) || 'Google ログインに失敗しました';
  } finally {
    $('btn-login-google').disabled = false;
  }
};

if ($('btn-mp-bio-reg')) $('btn-mp-bio-reg').onclick = async () => {
  const r = await window.ScApp.authBioRegister({ username: (state.user && state.user.username) || '' });
  showToast((r && r.message) || (r && r.error) || '完了');
  if (r && r.ok) refreshMyPageBiometricUi();
};
if ($('btn-mp-bio-del')) $('btn-mp-bio-del').onclick = async () => {
  if (!confirm('このPCの Windows Hello 生体認証登録を解除しますか？')) return;
  await window.ScApp.authBioUnregister();
  refreshMyPageBiometricUi();
  showToast('Windows Hello 登録を解除しました');
};

async function handleAuthClick() {
  if (state.user) {
    if (confirm(`${state.user.display_name || state.user.username} からログアウトしますか？`)) {
      await window.ScApp.saveConfig({ authToken: '', cachedUser: null });
      state.config.authToken = '';
      state.user = null;
      renderUserPill();
      loadMyPage();
      loadBootstrapAndHome();
      showToast('ログアウトしました');
    }
  } else openLoginModal();
}
$('user-pill').onclick = handleAuthClick;
$('btn-mp-auth').onclick = handleAuthClick;
$('btn-login-cancel').onclick = () => $('modal-login').classList.remove('open');
$('btn-login-submit').onclick = async () => {
  const username = $('login-user').value.trim();
  const password = $('login-pass').value;
  const totp = $('login-totp').value.trim();
  if (!username || !password) { $('login-err').textContent = '入力してください'; return; }
  const res = await window.ScApp.api('POST', '/api/login', { username, password, ...(totp ? { totp } : {}) });
  if (res && res.data && res.data.requireTotp) {
    $('login-err').textContent = res.data.message || '二段階認証コード (6桁) を入力してください';
    $('login-totp').focus();
    return;
  }
  if (res && res.ok) {
    await finishDesktopLoginSuccess();
  } else {
    $('login-err').textContent = (res && res.data && res.data.error) || 'ログインに失敗しました';
  }
};
$('btn-series-close').onclick = () => $('modal-series').classList.remove('open');

// Watch actions
const opSkipBtnEl = $('btn-op-skip');
if (opSkipBtnEl) {
  opSkipBtnEl.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
  opSkipBtnEl.addEventListener('mousedown', (e) => { e.stopPropagation(); });
  opSkipBtnEl.onclick = (e) => {
    if (e) { e.stopPropagation(); e.preventDefault(); }
    if (isWpGuestLocked()) { showToast('同時視聴中: スキップはホストのみ可能です'); return; }
    const skipTo = Number(opSkipBtnEl.dataset.skipTo || (state.watchOpRange ? state.watchOpRange[1] : 0));
    if (skipTo > 0) {
      const dur = Number(watchVid.duration) || 0;
      const target = dur > 1 ? Math.min(dur - 0.5, skipTo + 0.35) : (skipTo + 0.35);
      watchVid.currentTime = target;
      opSkipBtnEl.classList.remove('show');
      if (watchVid.paused) watchVid.play().catch(() => {});
      showToast('スキップしました');
    }
  };
}
$('btn-bg-audio').onclick = async () => {
  const v = state.watchMeta; if (!v) return;
  const posSec = watchVid.currentTime || 0;
  watchVid.pause();
  const r = await window.ScApp.startBgAudio({ videoId: v.id, title: v.title, artist: v.uploaderName || 'StreamCast', thumbnailUrl: resolveImg(v.id, v.thumbnailUrl || v.thumbnail), positionSec: posSec });
  showToast(r && r.ok ? '音声ファイル (audio.m4a) でバックグラウンド再生中' : '音声再生の開始に失敗しました');
};
$('btn-offline-save').onclick = async () => {
  const v = state.watchMeta; if (!v) return;
  const r = await window.ScApp.offlineDownload({ videoId: v.id, title: v.title, uploaderName: v.uploaderName || '', thumbUrl: resolveImg(v.id, v.thumbnailUrl || v.thumbnail), durationSec: v.duration || 0 });
  showToast((r && r.message) || 'オフライン保存を開始しました');
};
$('btn-watchlist').onclick = async () => {
  if (!state.watchVideoId) return;
  const r = await window.ScApp.api('POST', `/api/watchlist/${encodeURIComponent(state.watchVideoId)}`, {});
  const inWl = r.data && ('inWatchlist' in r.data ? r.data.inWatchlist : r.data.added);
  showToast(r.ok ? (inWl ? 'マイリストに追加しました' : 'マイリストから削除しました') : 'ログインが必要です');
};
$('btn-like').onclick = async () => {
  if (!state.watchVideoId) return;
  const r = await window.ScApp.api('POST', `/api/videos/${encodeURIComponent(state.watchVideoId)}/rate`, { type: 'like' });
  if (!r.ok) { showToast((r.data && r.data.error) || 'ログインが必要です'); return; }
  const removed = r.data && r.data.action === 'removed';
  if (r.data && typeof r.data.likes === 'number') {
    $('btn-like').textContent = `👍 ${r.data.likes}`;
  }
  $('btn-like').classList.toggle('accent', !removed);
  showToast(removed ? '高評価を取り消しました' : '高評価しました');
};
$('btn-share-url').onclick = () => {
  if (!state.watchVideoId) return;
  window.ScApp.copyText(`${state.config.serverUrl}/video/watch.html?id=${state.watchVideoId}`);
  showToast('動画URLをコピーしました');
};
if ($('watch-reply-cancel')) $('watch-reply-cancel').onclick = () => setWatchReplyTarget(null);
$('watch-comment-send').onclick = async () => {
  const txt = $('watch-comment-input').value.trim(); if (!txt || !state.watchVideoId) return;
  const payload = { content: txt };
  if (state.watchReplyTarget) {
    payload.parent_id = state.watchReplyTarget.parentId;
    payload.reply_to_id = state.watchReplyTarget.replyToId;
  }
  const r = await window.ScApp.api('POST', `/api/videos/${encodeURIComponent(state.watchVideoId)}/comments`, payload);
  if (r.ok) {
    $('watch-comment-input').value = '';
    setWatchReplyTarget(null);
    loadWatchComments(state.watchVideoId);
    showToast(payload.parent_id ? '返信を投稿しました' : 'コメントを投稿しました');
  }
  else showToast((r.data && r.data.error) || 'ログインが必要です');
};
$('watch-comment-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('watch-comment-send').click();
});
  $('watch-desc').onclick = (e) => {
    const a = e.target && e.target.closest ? e.target.closest('a.sc-ext-link') : null;
    if (a && a.dataset && a.dataset.extUrl) {
      e.preventDefault();
      e.stopPropagation();
      openExternalLinkInterstitial(a.dataset.extUrl);
    }
  };
  if ($('btn-ext-back')) $('btn-ext-back').onclick = () => {
    pendingExternalUrl = '';
    const prev = state.history.pop() || (state.watchVideoId ? 'watch' : 'home');
    showView(prev, false);
  };
  if ($('btn-ext-proceed')) $('btn-ext-proceed').onclick = async () => {
    const url = pendingExternalUrl;
    if (!url) return;
    const r = await window.ScApp.openExternal(url);
    if (!r || !r.ok) showToast((r && r.error) || '外部リンクを開けませんでした');
  };
  if ($('wmini-meta')) $('wmini-meta').onclick = () => { if (state.watchVideoId) showView('watch'); };
// ミニプレイヤー表示中のライブ動画エリアをクリックした時も即座に再生画面へ戻る
watchStage.addEventListener('click', (e) => {
  if (document.body.classList.contains('has-watch-mini') && !state.tv.active) {
    e.preventDefault();
    e.stopPropagation();
    if (state.watchVideoId) showView('watch');
  }
}, true);
if ($('btn-wpg-cancel')) $('btn-wpg-cancel').onclick = () => {
  wpGuardPendingPlay = null;
  $('modal-wp-guard').classList.remove('open');
};
if ($('btn-wpg-return')) $('btn-wpg-return').onclick = () => {
  wpGuardPendingPlay = null;
  $('modal-wp-guard').classList.remove('open');
  if (state.tv.active && state.watchVideoId) {
    state.tv.watching = true;
    document.body.classList.add('tv-watching');
  }
  if (state.watchVideoId) showView('watch');
};
if ($('btn-wpg-leave-play')) $('btn-wpg-leave-play').onclick = () => {
  const fn = wpGuardPendingPlay;
  wpGuardPendingPlay = null;
  $('modal-wp-guard').classList.remove('open');
  wpLeaveRoom(false);
  if (typeof fn === 'function') fn();
};
if ($('wmini-toggle')) $('wmini-toggle').onclick = () => {
  if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
  if (watchVid.paused) watchVid.play().catch(() => {}); else watchVid.pause();
};
if ($('wmini-close')) $('wmini-close').onclick = () => {
  if (state.wp.roomId) wpLeaveRoom(true);
  stopWatchPlayback(true);
  state.watchVideoId = '';
  hideWatchMiniDock();
};
if (window.ScApp.onStopVideoOnHide) {
  window.ScApp.onStopVideoOnHide(() => {
    stopWatchPlayback(false);
    pauseShorts();
    stopLivePlayer();
    hideWatchMiniDock();
  });
}

// Shorts controls
const shortVid = $('short-video');
let holdTimer = null, holding = false;
shortVid.addEventListener('mousedown', () => {
  holding = false;
  holdTimer = setTimeout(() => { holding = true; shortVid.playbackRate = 2.0; $('short-speed-badge').style.display = 'block'; }, 260);
});
const releaseHold = () => {
  clearTimeout(holdTimer);
  if (holding) { shortVid.playbackRate = 1.0; $('short-speed-badge').style.display = 'none'; holding = false; return true; }
  return false;
};
shortVid.addEventListener('mouseup', () => { if (!releaseHold()) { if (shortVid.paused) shortVid.play().catch(() => {}); else shortVid.pause(); } });
shortVid.addEventListener('mouseleave', releaseHold);
shortVid.addEventListener('timeupdate', () => {
  if (state.shortSeeking || !shortVid.duration) return;
  $('short-seek').value = String(Math.round((shortVid.currentTime / shortVid.duration) * 1000));
  $('short-time').textContent = `${fmtDur(shortVid.currentTime)} / ${fmtDur(shortVid.duration)}`;
});
$('short-seek').oninput = (e) => { state.shortSeeking = true; if (shortVid.duration) shortVid.currentTime = (Number(e.target.value) / 1000) * shortVid.duration; };
$('short-seek').onchange = () => { state.shortSeeking = false; };
$('btn-short-prev').onclick = () => playShortAt(state.shortsIdx - 1);
$('btn-short-next').onclick = () => playShortAt(state.shortsIdx + 1);
$('btn-short-bg').onclick = async () => {
  const item = state.shortsList[state.shortsIdx]; if (!item) return;
  shortVid.pause();
  const r = await window.ScApp.startBgAudio({ videoId: item.id, title: item.title, artist: item.uploaderName || 'StreamCast', thumbnailUrl: resolveImg(item.id, item.thumbnailUrl || item.thumbnail), positionSec: shortVid.currentTime || 0 });
  showToast(r && r.ok ? '音声ファイル (audio.m4a) でバックグラウンド再生中' : '音声再生に失敗しました');
};
$('btn-short-offline').onclick = async () => {
  const item = state.shortsList[state.shortsIdx]; if (!item) return;
  const r = await window.ScApp.offlineDownload({ videoId: item.id, title: item.title, uploaderName: item.uploaderName || '', thumbUrl: resolveImg(item.id, item.thumbnailUrl || item.thumbnail), durationSec: item.duration || 0 });
  showToast((r && r.message) || 'オフライン保存を開始しました');
};
$('btn-short-watch').onclick = () => { const item = state.shortsList[state.shortsIdx]; if (item) openVideo(item.id, item.title); };
$('short-comment-send').onclick = async () => {
  const item = state.shortsList[state.shortsIdx]; const txt = $('short-comment-input').value.trim(); if (!item || !txt) return;
  const r = await window.ScApp.api('POST', `/api/videos/${encodeURIComponent(item.id)}/comments`, { content: txt });
  if (r.ok) { $('short-comment-input').value = ''; loadShortComments(item.id); showToast('コメントを投稿しました'); }
  else showToast((r.data && r.data.error) || 'ログインが必要です');
};

// Live controls
$('btn-live-close-player').onclick = stopLivePlayer;
$('live-chat-send').onclick = async () => {
  const msg = $('live-chat-input').value.trim(); if (!msg || !state.liveId) return;
  const r = await window.ScApp.api('POST', `/api/live/${encodeURIComponent(state.liveId)}/chat`, { message: msg });
  if (r.ok) { $('live-chat-input').value = ''; loadLiveChat(); } else showToast('ログインが必要です');
};
$('btn-copy-rtmp').onclick = () => { window.ScApp.copyText($('obs-rtmp-url').value); showToast('RTMP URLをコピーしました'); };
$('btn-copy-skey').onclick = () => { window.ScApp.copyText($('obs-stream-key').value); showToast('ストリームキーをコピーしました'); };
$('btn-obs-save').onclick = async () => {
  const r = await window.ScApp.api('PUT', '/api/live/my-stream', { title: $('obs-title').value.trim(), description: $('obs-desc').value.trim() });
  showToast(r.ok ? '配信情報を保存しました' : '保存に失敗しました');
};
$('btn-obs-reset-key').onclick = async () => {
  if (!confirm('ストリームキーを再発行しますか？')) return;
  const r = await window.ScApp.api('POST', '/api/live/stream-key/reset', {});
  if (r.ok) { showToast('ストリームキーを再発行しました'); loadObsConfig(); }
};

// Library / Channel / Studio / Remote / MyPage / Settings actions
$('btn-create-playlist').onclick = async () => {
  const title = prompt('新しいプレイリスト名を入力');
  if (!title || !title.trim()) return;
  const r = await window.ScApp.api('POST', '/api/playlists', { title: title.trim(), visibility: 'public' });
  showToast(r.ok ? 'プレイリストを作成しました' : 'ログインが必要です');
  if (r.ok) loadBootstrapAndHome();
};
$('btn-ch-sub').onclick = async () => {
  if (!state.channelId) return;
  const r = await window.ScApp.api('POST', `/api/channels/${encodeURIComponent(state.channelId)}/subscribe`, {});
  if (r.ok) { showToast(r.data && r.data.subscribed ? 'チャンネル登録しました' : '登録を解除しました'); openChannel(state.channelId); }
  else showToast('ログインが必要です');
};

$('btn-pick-file').onclick = async () => {
  const f = await window.ScApp.pickVideoFile();
  if (!f) return;
  state.pickedFile = f;
  $('upload-file-label').textContent = `${f.name} (${(f.size / (1024 * 1024)).toFixed(1)} MB)`;
  if (!$('up-title').value.trim()) $('up-title').value = f.name.replace(/\.[^.]+$/, '');
};
$('btn-start-url-dl').onclick = async () => {
  const url = $('url-dl-input').value.trim();
  if (!/^https?:\/\/\S+/i.test(url)) { showToast('有効な動画またはプレイリストURL (https://...) を入力してください'); return; }
  const batch = $('url-dl-batch').checked;
  const title = $('url-dl-title').value.trim();
  const payload = {
    url,
    quality: $('url-dl-quality').value || '1080',
    description: $('url-dl-desc').value.trim(),
    visibility: $('url-dl-visibility').value,
    category: $('url-dl-category').value,
    rating: $('url-dl-rating').value
  };
  if (title) {
    payload.title = title;
    if (batch) payload.playlist_title = title;
  }
  if (batch) {
    payload.download_mode = 'batch';
    payload.batch = true;
    payload.max_items = 200;
  }
  $('btn-start-url-dl').disabled = true;
  $('url-dl-status').textContent = batch ? 'プレイリスト解析＆一括取得をキューへ登録中...' : 'URLから動画取得を開始しています...';
  const r = await window.ScApp.api('POST', batch ? '/api/yt-download-batch' : '/api/yt-download', payload);
  $('btn-start-url-dl').disabled = false;
  if (r && r.ok) {
    const msg = (r.data && r.data.message) || (batch ? 'プレイリストの一括取得を開始しました' : 'URLからの取得を開始しました');
    $('url-dl-status').textContent = msg;
    $('url-dl-input').value = '';
    $('url-dl-title').value = '';
    $('url-dl-desc').value = '';
    showToast(msg);
    loadStudioVideos();
  } else {
    const err = (r && r.data && r.data.error) || 'URL取り込みの開始に失敗しました（ログイン・権限を確認してください）';
    $('url-dl-status').textContent = err;
    showToast(err);
  }
};
$('btn-start-upload').onclick = async () => {
  if (!state.pickedFile) { showToast('動画ファイルを選択してください'); return; }
  $('upload-prog-wrap').style.display = 'block';
  $('upload-prog-bar').style.width = '2%';
  $('upload-prog-text').textContent = 'アップロード開始...';
  $('btn-start-upload').disabled = true;
  const r = await window.ScApp.uploadVideoFile({
    filePath: state.pickedFile.path, title: $('up-title').value.trim(), description: $('up-desc').value.trim(),
    visibility: $('up-visibility').value, category: $('up-category').value, rating: $('up-rating').value
  });
  $('btn-start-upload').disabled = false;
  if (r.ok) {
    $('upload-prog-bar').style.width = '100%';
    $('upload-prog-text').textContent = 'アップロード完了（変換処理を開始しました）';
    showToast('アップロードが完了しました');
    state.pickedFile = null;
    $('upload-file-label').textContent = '未選択';
  } else {
    $('upload-prog-text').textContent = `失敗: ${r.error || 'エラー'}`;
    showToast(r.error || 'アップロードに失敗しました');
  }
};
window.ScApp.onUploadProgress((p) => {
  $('upload-prog-bar').style.width = `${p.pct}%`;
  $('upload-prog-text').textContent = `アップロード中 ${p.pct}% (${(p.sent / (1024 * 1024)).toFixed(1)} / ${(p.total / (1024 * 1024)).toFixed(1)} MB)`;
});

$('btn-ed-cancel').onclick = () => $('modal-edit-video').classList.remove('open');
$('btn-ed-save').onclick = async () => {
  const id = $('ed-id').value;
  const r = await window.ScApp.api('PUT', `/api/videos/${encodeURIComponent(id)}`, {
    title: $('ed-title').value.trim(), description: $('ed-desc').value.trim(), visibility: $('ed-vis').value, category: $('ed-cat').value
  });
  $('modal-edit-video').classList.remove('open');
  showToast(r.ok ? '動画情報を更新しました' : '更新に失敗しました');
  loadStudioVideos();
};

$('btn-remote-connect').onclick = connectTvRemote;
document.querySelectorAll('[data-rc]').forEach((b) => { b.onclick = () => sendTvRemoteCmd(b.dataset.rc); });

$('btn-mp-save').onclick = async () => {
  const r = await window.ScApp.api('PUT', '/api/users/me', { display_name: $('mp-display-name').value.trim(), bio: $('mp-bio').value.trim() });
  showToast(r.ok ? 'プロフィールを保存しました' : '保存に失敗しました');
  if (r.ok) loadBootstrapAndHome();
};
$('btn-mp-pass-save').onclick = async () => {
  const r = await window.ScApp.api('POST', '/api/users/me/password', { currentPassword: $('mp-old-pass').value, newPassword: $('mp-new-pass').value });
  showToast(r.ok ? 'パスワードを更新しました' : ((r.data && r.data.error) || '更新に失敗しました'));
  if (r.ok) { $('mp-old-pass').value = ''; $('mp-new-pass').value = ''; }
};

$('btn-set-test').onclick = async () => {
  $('set-conn-msg').style.color = '#94a3b8';
  $('set-conn-msg').textContent = '接続確認中...';
  const r = await window.ScApp.testConnection($('set-server-url').value.trim());
  $('set-conn-msg').style.color = r.ok ? '#10b981' : '#ef4444';
  $('set-conn-msg').textContent = r.message;
};
$('btn-set-save').onclick = async () => {
  const serverUrl = $('set-server-url').value.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(serverUrl)) { showToast('http:// または https:// で始まるURLを入力してください'); return; }
  state.config = await window.ScApp.saveConfig({
    serverUrl,
    maxQualityHeight: Number($('set-max-q').value || 0),
    defaultSpeed: Number($('set-speed').value || 1),
    seekSeconds: Number($('set-seek').value || 10),
    offlineQuality: $('set-offline-q').value || '720p',
    autoPlayNext: $('set-auto-next').checked,
    autoSkipIntro: $('set-auto-skip').checked,
    defaultSubtitles: $('set-def-sub').checked,
    startInTvMode: $('set-start-tv').checked,
    minimizeToTray: $('set-tray').checked
  });
  updateQualityBadge();
  showToast('設定を保存しました');
};
$('btn-set-clear-offline').onclick = async () => {
  if (!confirm('オフライン保存データをすべて削除しますか？')) return;
  await window.ScApp.offlineClearAll();
  refreshOfflineView();
  showToast('オフラインデータを削除しました');
};
$('btn-set-check-update').onclick = () => checkAppUpdates(false);
$('update-pill').onclick = () => openUpdateModal(state.pendingUpdate);
$('btn-upd-later').onclick = () => $('modal-update').classList.remove('open');
$('btn-upd-now').onclick = async () => {
  if (!state.pendingUpdate) return;
  $('btn-upd-now').disabled = true;
  $('btn-upd-later').disabled = true;
  $('upd-prog-wrap').style.display = 'block';
  $('upd-prog-bar').style.width = '2%';
  $('upd-prog-text').textContent = 'アプリ内で更新ファイルをダウンロードしています...';
  const r = await window.ScApp.downloadAndInstallUpdate({
    downloadUrl: state.pendingUpdate.downloadUrl,
    version: state.pendingUpdate.latestVersion,
    isPortable: Boolean(state.pendingUpdate.isPortable)
  });
  if (!r || !r.ok) {
    $('btn-upd-now').disabled = false;
    $('btn-upd-later').disabled = false;
    $('upd-prog-text').textContent = `失敗: ${(r && r.error) || 'エラー'}`;
    showToast('アップデートの適用に失敗しました');
  }
};
window.ScApp.onUpdateProgress((p) => {
  const pct = Math.max(0, Math.min(100, Number(p && p.pct) || 0));
  $('upd-prog-bar').style.width = `${pct}%`;
  const stage = (p && p.stage) || '';
  if (stage === 'verifying') {
    $('upd-prog-text').textContent = '更新ファイルを検証しています...';
  } else if (stage === 'applying') {
    $('upd-prog-text').textContent = 'アプリ内でサイレント更新を適用しています...';
  } else if (stage === 'restarting' || pct >= 100) {
    $('upd-prog-text').textContent = '更新完了 · アプリを自動で再起動します...';
  } else {
    const readMb = p && p.readBytes ? (p.readBytes / (1024 * 1024)).toFixed(1) : '0.0';
    const totalMb = p && p.totalBytes > 1024 ? (p.totalBytes / (1024 * 1024)).toFixed(1) : '';
    const spd = p && p.speedBps > 0 ? ` · ${(p.speedBps / (1024 * 1024)).toFixed(1)} MB/s` : '';
    const sz = totalMb ? ` (${readMb} / ${totalMb} MB${spd})` : '';
    $('upd-prog-text').textContent = `アプリ内でダウンロード中... ${pct}%${sz}`;
  }
});

// Audio dock & IPC listeners
const dockSeek = $('dock-seek');
dockSeek.onmousedown = () => { state.dockSeeking = true; };
dockSeek.onmouseup = () => { state.dockSeeking = false; window.ScApp.audioSeek(Number(dockSeek.value)); };
dockSeek.onchange = () => { state.dockSeeking = false; window.ScApp.audioSeek(Number(dockSeek.value)); };
$('dock-vol').oninput = (e) => window.ScApp.audioVolume(Number(e.target.value));
$('dock-toggle').onclick = () => window.ScApp.audioToggle();
$('dock-stop').onclick = () => window.ScApp.audioStop();
$('dock-meta').onclick = () => { if (state.audioVideoId) openVideo(state.audioVideoId); };

window.ScApp.onAudioState((st) => {
  const active = Boolean(st && st.active);
  document.body.classList.toggle('has-audio', active);
  if (!active) { state.audioVideoId = ''; return; }
  state.audioVideoId = st.videoId || '';
  $('dock-title').textContent = st.title || '音声再生中';
  $('dock-sub').textContent = `${st.artist || 'StreamCast'} · audio.m4a バックグラウンド`;
  if (st.thumbnailUrl) $('dock-thumb').src = proxyImgUrl(st.thumbnailUrl);
  $('dock-play-icon').innerHTML = st.playing
    ? '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>'
    : '<polygon points="7,4 20,12 7,20"/>';
  if (!state.dockSeeking && st.duration > 0) { dockSeek.max = String(st.duration); dockSeek.value = String(st.currentTime || 0); }
  $('dock-cur').textContent = fmtDur(st.currentTime);
  $('dock-dur').textContent = fmtDur(st.duration);
});
window.ScApp.onOfflineUpdated((list) => { state.offlineItems = list || []; if (state.view === 'offline') renderOfflineView(); });
window.ScApp.onConfigUpdated((cfg) => { state.config = cfg; updateQualityBadge(); applyDesktopQualityCap(state.watchHls); applyDesktopQualityCap(state.shortsHls); });
window.ScApp.onMiniChanged((mini) => {
  const active = Boolean(mini);
  document.body.classList.toggle('mini-mode', active);
  $('btn-mini').classList.toggle('active', active);
  const hudMini = $('hud-mini');
  if (hudMini) {
    hudMini.classList.toggle('active', active);
    hudMini.textContent = active ? '戻す' : 'PiP';
    hudMini.title = active ? '通常ウィンドウに戻す (Ctrl+Shift+M)' : '小窓 PiP モード (Ctrl+Shift+M)';
  }
});
window.ScApp.onToggleTvMode(() => { if (state.tv.active) exitTvMode(); else enterTvMode(); });
window.ScApp.onOpenSettingsView(() => { if (state.tv.active) exitTvMode(); showView('settings'); });

// ─── Windows TVモード (TVer/ABEMA風 10-foot UI + WebSocket リモコン受信) ───

const TV_RAIL_KEYS = ['search', 'home', 'live', 'series', 'watchlist', 'party', 'refresh', 'exit'];
let tvHudTimer = null;

function showTvHud(msg) {
  const el = $('tv-player-hud');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(tvHudTimer);
  tvHudTimer = setTimeout(() => el.classList.remove('show'), 1800);
}

function enterTvMode(playSplash = true) {
  if (playSplash) showLaunchSplash(true);
  state.tv.active = true;
  state.tv.watching = false;
  document.body.classList.add('tv-mode');
  document.body.classList.remove('tv-watching');
  window.ScApp.setFullscreen(true);
  connectTvReceiverWs();
  buildTvShelves(state.tv.tab || 'home');
  if (playSplash) hideLaunchSplash(750);
}

function exitTvMode() {
  state.tv.active = false;
  state.tv.watching = false;
  $('tv-search-modal').classList.remove('open');
  document.body.classList.remove('tv-mode', 'tv-watching');
  window.ScApp.setFullscreen(false);
  disconnectTvReceiverWs();
  stopWatchPlayback(false);
  stopLivePlayer();
}

function setTvPinUi(online, pin, needLogin = false, errMsg = '') {
  if (pin) state.tv.pin = pin;
  state.tv.needLogin = Boolean(needLogin);
  const dot = $('tv-pin-dot');
  const txt = $('tv-pin-text');
  if (dot) dot.classList.toggle('online', Boolean(online));
  if (!txt) return;
  if (online && state.tv.pin && state.tv.pin !== '------') {
    txt.innerHTML = `TV待機中 / PIN: <span class="tv-pin-code">${esc(state.tv.pin)}</span>`;
  } else if (needLogin) {
    txt.textContent = 'クリックしてログイン（6桁PINを表示）';
  } else if (errMsg) {
    txt.textContent = errMsg;
  } else {
    txt.textContent = 'TV接続中...';
  }
}

function publishTvStateNow() {
  if (!state.tv.active) return;
  const playing = state.tv.watching && !watchVid.paused;
  const v = state.watchMeta;
  window.ScApp.tvWsPublishState({
    screen: state.tv.watching ? 'player' : 'home',
    videoId: state.tv.watching ? (state.watchVideoId || '') : '',
    title: state.tv.watching ? ((v && v.title) || '') : 'Windows TV ホーム',
    thumbnail: (v && v.thumbnail) || 'thumbnail.jpg',
    playing,
    currentTime: state.tv.watching ? (watchVid.currentTime || 0) : 0,
    duration: state.tv.watching ? (watchVid.duration || 0) : 0,
    volume: watchVid.volume,
    playbackRate: watchVid.playbackRate
  });
}

function connectTvReceiverWs() {
  if (!state.tv.active) return;
  setTvPinUi(false, null, false);
  window.ScApp.tvWsStart();
  clearInterval(state.tv.stateTimer);
  state.tv.stateTimer = setInterval(publishTvStateNow, 3000);
}

function disconnectTvReceiverWs() {
  clearInterval(state.tv.stateTimer);
  window.ScApp.tvWsStop();
}

window.ScApp.onTvPinState((d) => {
  if (!d) return;
  setTvPinUi(Boolean(d.online), d.pin || null, Boolean(d.needLogin), d.error || '');
  if (d.online) publishTvStateNow();
});
window.ScApp.onTvCommand((m) => {
  if (state.tv.active && m) handleWindowsTvCommand(m);
});
$('tv-pin-pill').onclick = () => {
  if (state.tv.needLogin || !state.user) {
    openLoginModal();
  } else if (state.tv.pin && state.tv.pin !== '------') {
    window.ScApp.copyText(state.tv.pin);
    showTvHud(`PIN ${state.tv.pin} をコピーしました`);
  } else {
    connectTvReceiverWs();
  }
};

function buildTvShelves(tab = 'home', customShelves = null) {
  state.tv.tab = tab;
  const h = state.home || {};
  const labelMap = { home: 'ホーム', live: 'ライブ配信', series: 'シリーズ・プレイリスト', watchlist: 'マイリスト', search: '検索結果' };
  $('tv-section-indicator').textContent = labelMap[tab] || 'ホーム';
  document.querySelectorAll('.tv-rail-btn').forEach((b) => b.classList.toggle('active', b.dataset.tvrail === tab));

  let shelves = customShelves;
  if (!shelves) {
    shelves = [];
    if (tab === 'home') {
      if ((h.continueWatching || []).length) shelves.push({ title: '続けて観る', items: h.continueWatching });
      if ((h.liveStreams || []).length) shelves.push({ title: 'ライブ配信中', items: h.liveStreams.map((x) => ({ ...x, isLive: true })) });
      if ((h.recommended || []).length) shelves.push({ title: 'あなたへのおすすめ', items: h.recommended });
      else if ((h.featured || []).length) shelves.push({ title: 'おすすめタイトル', items: h.featured });
      if ((h.recent || []).length) shelves.push({ title: '新着タイトル', items: h.recent });
      if ((h.watchlist || []).length) shelves.push({ title: 'マイリスト', items: h.watchlist });
      if ((h.series || []).length) shelves.push({ title: 'シリーズ', items: h.series.map((x) => ({ ...x, isSeries: true })) });
      (h.categoryRows || []).forEach((cr) => { if ((cr.items || []).length) shelves.push({ title: cr.name, items: cr.items }); });
    } else if (tab === 'live') {
      const ls = (h.liveStreams || []).map((x) => ({ ...x, isLive: true }));
      if (ls.length) shelves.push({ title: '配信中のライブ', items: ls });
    } else if (tab === 'series') {
      const ss = (h.series || []).map((x) => ({ ...x, isSeries: true }));
      if (ss.length) shelves.push({ title: 'シリーズ・プレイリスト', items: ss });
    } else if (tab === 'watchlist') {
      if ((h.watchlist || []).length) shelves.push({ title: 'マイリスト', items: h.watchlist });
      if ((h.continueWatching || []).length) shelves.push({ title: '続けて観る', items: h.continueWatching });
    }
  }

  state.tv.shelves = shelves;
  state.tv.rowCols = shelves.map(() => 0);

  const root = $('tv-shelves');
  if (!shelves.length) {
    root.innerHTML = `<div style="color:#8a9bb5;font-size:16px;padding:36px 0;">表示できる作品がありません（左メニューで別カテゴリを選択してください）</div>`;
    state.tv.zone = 'rail';
    state.tv.railIdx = Math.max(0, TV_RAIL_KEYS.indexOf(tab));
    applyTvFocusUi();
    return;
  }

  root.innerHTML = shelves.map((sh, si) => `
    <div class="tv-shelf" data-shelf="${si}">
      <h2 class="tv-shelf-title">${esc(sh.title)}</h2>
      <div class="tv-shelf-track" data-track="${si}">
        ${sh.items.map((it, ci) => {
          const thumb = it.isSeries
            ? (it.thumbnailUrl ? proxyImgUrl(it.thumbnailUrl) : resolveImg(it.firstVideoId || it.id, it.thumbnail))
            : it.isLive
              ? (it.thumbnailUrl ? proxyImgUrl(it.thumbnailUrl) : PLACEHOLDER_THUMB)
              : resolveImg(it.id, it.thumbnailUrl || it.thumbnail);
          const badge = it.isLive
            ? `<span class="tv-card-badge live">LIVE · ${it.viewerCount || 0}人</span>`
            : it.isSeries
              ? `<span class="tv-card-badge">全${it.videoCount || 0}話</span>`
              : `<span class="tv-card-badge">${fmtDur(it.duration)}</span>`;
          const prog = it.progressRatio > 0.02
            ? `<div class="tv-card-prog"><div style="width:${Math.min(100, Math.round(it.progressRatio * 100))}%"></div></div>`
            : '';
          const meta = it.isSeries ? 'シリーズ' : [it.uploaderName || it.uploader_name, it.isLive ? '配信中' : fmtViews(it.views)].filter(Boolean).join(' · ');
          return `
            <div class="tv-card" data-si="${si}" data-ci="${ci}">
              <div class="tv-card-thumb-wrap">
                <img class="tv-card-thumb" src="${esc(thumb)}" loading="lazy" onerror="scWinImgErr(this, '${esc(imgFallbackUrl(it.firstVideoId || it.id))}')" alt="">
                ${badge}
                ${prog}
              </div>
              <div class="tv-card-body">
                <div class="tv-card-title">${esc(it.title || '無題')}</div>
                <div class="tv-card-meta">${esc(meta)}</div>
              </div>
            </div>`;
        }).join('')}
      </div>
    </div>
  `).join('');

  root.querySelectorAll('.tv-card').forEach((el) => {
    const si = Number(el.dataset.si);
    const ci = Number(el.dataset.ci);
    el.onmouseenter = () => {
      state.tv.zone = 'shelf';
      state.tv.shelfIdx = si;
      state.tv.colIdx = ci;
      state.tv.rowCols[si] = ci;
      applyTvFocusUi(false);
    };
    el.onclick = () => {
      state.tv.zone = 'shelf';
      state.tv.shelfIdx = si;
      state.tv.colIdx = ci;
      activateTvSelectedItem();
    };
  });

  state.tv.zone = 'shelf';
  state.tv.shelfIdx = 0;
  state.tv.colIdx = 0;
  applyTvFocusUi(true);
}

function updateTvHeroPreview(item) {
  if (!item) return;
  const bg = item.isSeries
    ? (item.thumbnailUrl ? proxyImgUrl(item.thumbnailUrl) : resolveImg(item.firstVideoId || item.id, item.thumbnail))
    : item.isLive
      ? (item.thumbnailUrl ? proxyImgUrl(item.thumbnailUrl) : PLACEHOLDER_THUMB)
      : resolveImg(item.id, item.thumbnailUrl || item.thumbnail);
  $('tv-hero-bg').src = bg;
  const badge = item.isLive
    ? `LIVE配信中 · ${item.viewerCount || 0}人視聴中`
    : item.isSeries
      ? `シリーズ · 全${item.videoCount || 0}話`
      : [String(item.category || 'MOVIE').toUpperCase(), item.rating, item.duration ? fmtDur(item.duration) : '', item.uploaderName || item.uploader_name].filter(Boolean).join(' · ');
  $('tv-hero-badge').textContent = badge || 'STREAMCAST TV';
  $('tv-hero-title').textContent = item.title || '無題';
  $('tv-hero-desc').textContent = (item.description || '').trim() || (item.uploaderName ? `配信: ${item.uploaderName}` : '');
}

function applyTvFocusUi(doScroll = true) {
  document.querySelectorAll('.tv-focused').forEach((n) => n.classList.remove('tv-focused'));
  if (state.tv.zone === 'rail') {
    const btns = Array.from(document.querySelectorAll('.tv-rail-btn'));
    state.tv.railIdx = Math.max(0, Math.min(btns.length - 1, state.tv.railIdx));
    const b = btns[state.tv.railIdx];
    if (b) b.classList.add('tv-focused');
    return;
  }
  const shelves = state.tv.shelves;
  if (!shelves.length) return;
  state.tv.shelfIdx = Math.max(0, Math.min(shelves.length - 1, state.tv.shelfIdx));
  const row = shelves[state.tv.shelfIdx];
  state.tv.colIdx = Math.max(0, Math.min(row.items.length - 1, state.tv.colIdx));
  state.tv.rowCols[state.tv.shelfIdx] = state.tv.colIdx;

  const card = document.querySelector(`.tv-card[data-si="${state.tv.shelfIdx}"][data-ci="${state.tv.colIdx}"]`);
  if (card) {
    card.classList.add('tv-focused');
    updateTvHeroPreview(row.items[state.tv.colIdx]);
    if (doScroll) {
      const track = card.closest('.tv-shelf-track');
      if (track) {
        if (state.tv.colIdx === 0) {
          track.scrollLeft = 0;
        } else {
          const targetL = card.offsetLeft - Math.max(0, (track.clientWidth - card.offsetWidth) / 2);
          track.scrollLeft = Math.max(0, targetL);
        }
      }
      const shelfEl = card.closest('.tv-shelf');
      const scroller = $('tv-shelves');
      if (shelfEl && scroller) {
        const topInScroller = shelfEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
        scroller.scrollTop = Math.max(0, topInScroller - 14);
      }
    }
  }
}

async function activateTvSelectedItem() {
  if (state.tv.zone === 'rail') {
    const key = TV_RAIL_KEYS[state.tv.railIdx];
    if (key === 'exit') { exitTvMode(); return; }
    if (key === 'party') { openWatchPartyModal(); return; }
    if (key === 'refresh') {
      await loadBootstrapAndHome();
      buildTvShelves(state.tv.tab);
      showTvHud('最新の情報に更新しました');
      return;
    }
    if (key === 'search') {
      $('tv-search-modal').classList.add('open');
      $('tv-search-input').focus();
      return;
    }
    buildTvShelves(key);
    return;
  }
  const sh = state.tv.shelves[state.tv.shelfIdx];
  const item = sh && sh.items[state.tv.colIdx];
  if (!item) return;
  if (item.isSeries) {
    const r = await window.ScApp.api('GET', `/api/app/playlists/${encodeURIComponent(item.id)}/details`);
    const eps = [];
    ((r && r.data && r.data.seasons) || []).forEach((s) => (s.episodes || []).forEach((ep) => eps.push(ep)));
    if (eps.length) {
      buildTvShelves('series', [{ title: `${item.title}（エピソード）`, items: eps }]);
    } else if (item.firstVideoId) {
      openTvFullscreenVideo(item.firstVideoId, item.title);
    }
  } else if (item.isLive) {
    state.tv.watching = true;
    document.body.classList.add('tv-watching');
    openLiveWatch(item.id, item.title);
    publishTvStateNow();
  } else {
    openTvFullscreenVideo(item.id, item.title);
  }
}

async function openTvFullscreenVideo(videoId, title = '', startSec = 0) {
  state.tv.watching = true;
  document.body.classList.add('tv-watching');
  await openVideo(videoId, title);
  if (startSec > 0) {
    const applySeek = () => { watchVid.currentTime = startSec; };
    if (watchVid.readyState >= 1) applySeek(); else watchVid.addEventListener('loadedmetadata', applySeek, { once: true });
  }
  showTvHud(title || '再生開始');
  publishTvStateNow();
}

function exitTvFullscreenVideo() {
  stopWatchPlayback(true);
  stopLivePlayer();
  state.tv.watching = false;
  document.body.classList.remove('tv-watching');
  applyTvFocusUi(true);
  publishTvStateNow();
}

async function runTvSearchQuery(q) {
  const query = String(q || '').trim();
  $('tv-search-modal').classList.remove('open');
  if (!query) return;
  const r = await window.ScApp.api('GET', `/api/search?type=video&q=${encodeURIComponent(query)}`);
  const items = (r && r.data && (r.data.videos || r.data.items)) || [];
  buildTvShelves('search', [{ title: `「${query}」の検索結果 (${items.length}件)`, items }]);
}

function handleTvDpad(dir) {
  const now = Date.now();
  if (dir === state.tv.lastDpadDir && (now - state.tv.lastDpadTs) < 60) return;
  state.tv.lastDpadDir = dir;
  state.tv.lastDpadTs = now;

  if ($('tv-search-modal').classList.contains('open')) {
    if (dir === 'back') $('tv-search-modal').classList.remove('open');
    return;
  }

  // 全画面再生中の十字キー操作
  if (state.tv.watching) {
    if (dir === 'back') { exitTvFullscreenVideo(); return; }
    if (dir === 'home') { exitTvFullscreenVideo(); buildTvShelves('home'); return; }
    if (dir === 'left') { watchVid.currentTime = Math.max(0, watchVid.currentTime - 10); showTvHud('-10秒'); publishTvStateNow(); return; }
    if (dir === 'right') { watchVid.currentTime += 10; showTvHud('+10秒'); publishTvStateNow(); return; }
    if (dir === 'up') {
      if ($('btn-op-skip').classList.contains('show') && state.watchOpRange) {
        watchVid.currentTime = state.watchOpRange[1]; $('btn-op-skip').classList.remove('show'); showTvHud('OPスキップ');
      } else {
        watchVid.muted = false; watchVid.volume = Math.min(1, Math.round((watchVid.volume + 0.1) * 10) / 10); showTvHud(`音量 ${Math.round(watchVid.volume * 100)}%`);
      }
      return;
    }
    if (dir === 'down') {
      watchVid.volume = Math.max(0, Math.round((watchVid.volume - 0.1) * 10) / 10); showTvHud(`音量 ${Math.round(watchVid.volume * 100)}%`);
      return;
    }
    if (dir === 'select') {
      if (watchVid.paused) { watchVid.play().catch(() => {}); showTvHud('再生'); }
      else { watchVid.pause(); showTvHud('一時停止'); }
      publishTvStateNow();
      return;
    }
    return;
  }

  // ホーム/棚ブラウズ中: 厳密な 2ゾーン ('rail' | 'shelf') 決定論的移動
  if (dir === 'home') { buildTvShelves('home'); return; }
  if (dir === 'back') {
    if (state.tv.tab !== 'home') { buildTvShelves('home'); return; }
    if (state.tv.zone === 'shelf') { state.tv.zone = 'rail'; applyTvFocusUi(false); return; }
    exitTvMode();
    return;
  }
  if (dir === 'select') { activateTvSelectedItem(); return; }

  if (state.tv.zone === 'rail') {
    if (dir === 'up') state.tv.railIdx = Math.max(0, state.tv.railIdx - 1);
    else if (dir === 'down') state.tv.railIdx = Math.min(TV_RAIL_KEYS.length - 1, state.tv.railIdx + 1);
    else if (dir === 'right' && state.tv.shelves.length > 0) state.tv.zone = 'shelf';
    applyTvFocusUi(true);
    return;
  }

  // zone === 'shelf'
  if (dir === 'left') {
    if (state.tv.colIdx > 0) {
      state.tv.colIdx--;
    } else {
      // 先頭カードで左を押したときだけ左メニューレールへ自然に移動 (TVer / ABEMA 標準操作)
      state.tv.zone = 'rail';
    }
  } else if (dir === 'right') {
    const curRow = state.tv.shelves[state.tv.shelfIdx];
    if (curRow && state.tv.colIdx < curRow.items.length - 1) state.tv.colIdx++;
  } else if (dir === 'up') {
    if (state.tv.shelfIdx > 0) {
      state.tv.shelfIdx--;
      const targetRow = state.tv.shelves[state.tv.shelfIdx];
      const rem = state.tv.rowCols[state.tv.shelfIdx] || 0;
      state.tv.colIdx = Math.min(targetRow.items.length - 1, rem);
    }
  } else if (dir === 'down') {
    if (state.tv.shelfIdx < state.tv.shelves.length - 1) {
      state.tv.shelfIdx++;
      const targetRow = state.tv.shelves[state.tv.shelfIdx];
      const rem = state.tv.rowCols[state.tv.shelfIdx] || 0;
      state.tv.colIdx = Math.min(targetRow.items.length - 1, rem);
    }
  }
  applyTvFocusUi(true);
}

function handleWindowsTvCommand(m) {
  const a = m.action;
  const val = m.value;
  if (a === 'cast_play' && m.payload && m.payload.videoId) {
    openTvFullscreenVideo(m.payload.videoId, m.payload.title || '', Number(m.payload.startSec || 0));
    return;
  }
  if (a === 'text_input' && typeof val === 'string' && val.trim()) {
    if (state.tv.watching) exitTvFullscreenVideo();
    runTvSearchQuery(val.trim());
    return;
  }
  if (a === 'dpad') { handleTvDpad(String(val || '')); return; }
  if (!state.tv.watching) {
    if (a === 'toggle_play' || a === 'play') handleTvDpad('select');
    return;
  }
  if (a === 'play') { watchVid.play().catch(() => {}); showTvHud('再生'); }
  else if (a === 'pause') { watchVid.pause(); showTvHud('一時停止'); }
  else if (a === 'toggle_play') { if (watchVid.paused) { watchVid.play().catch(() => {}); showTvHud('再生'); } else { watchVid.pause(); showTvHud('一時停止'); } }
  else if (a === 'seek' && typeof val === 'number') { watchVid.currentTime = Math.max(0, val); showTvHud(fmtDur(val)); }
  else if (a === 'seek_delta' && typeof val === 'number') { watchVid.currentTime = Math.max(0, watchVid.currentTime + val); showTvHud(`${val > 0 ? '+' : ''}${val}秒`); }
  else if (a === 'set_rate' && typeof val === 'number') { watchVid.playbackRate = val; showTvHud(`${val}x`); }
  else if (a === 'set_volume' && typeof val === 'number') { watchVid.muted = false; watchVid.volume = Math.max(0, Math.min(1, val)); showTvHud(`音量 ${Math.round(watchVid.volume * 100)}%`); }
  else if (a === 'toggle_mute') { watchVid.muted = !watchVid.muted; showTvHud(watchVid.muted ? 'ミュート' : 'ミュート解除'); }
  else if (a === 'skip_op') {
    const sk = Number($('btn-op-skip').dataset.skipTo || (state.watchOpRange ? state.watchOpRange[1] : 0));
    if (sk > 0) { watchVid.currentTime = sk; $('btn-op-skip').classList.remove('show'); showTvHud('スキップ'); }
  } else if (a === 'toggle_subtitle') {
    if (window.ScPlayerPro) window.ScPlayerPro.toggleSubtitleQuick();
  }
  else if (a === 'next' && state.watchNextCandidate) { openTvFullscreenVideo(state.watchNextCandidate.id, state.watchNextCandidate.title); }
  else if (a === 'prev') { if (watchVid.currentTime > 5) watchVid.currentTime = 0; else exitTvFullscreenVideo(); }
  publishTvStateNow();
}

$('btn-tv-mode').onclick = () => enterTvMode();
$('nav-tv-mode').onclick = () => enterTvMode();
document.querySelectorAll('.tv-rail-btn').forEach((b, idx) => {
  b.onmouseenter = () => { state.tv.zone = 'rail'; state.tv.railIdx = idx; applyTvFocusUi(false); };
  b.onclick = () => { state.tv.zone = 'rail'; state.tv.railIdx = idx; activateTvSelectedItem(); };
});
$('btn-tv-search-go').onclick = () => runTvSearchQuery($('tv-search-input').value);
$('btn-tv-search-close').onclick = () => $('tv-search-modal').classList.remove('open');
$('tv-search-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runTvSearchQuery($('tv-search-input').value);
  else if (e.key === 'Escape') $('tv-search-modal').classList.remove('open');
});

// Keyboard shortcuts
window.addEventListener('keydown', (e) => {
  const tag = (e.target && e.target.tagName) || '';
  if (e.key === 'F11' || ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 't')) {
    e.preventDefault();
    if (state.tv.active) exitTvMode(); else enterTvMode();
    return;
  }
  if (state.tv.active) {
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (e.key === 'ArrowUp') { e.preventDefault(); handleTvDpad('up'); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); handleTvDpad('down'); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); handleTvDpad('left'); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); handleTvDpad('right'); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleTvDpad('select'); }
    else if (e.key === 'Escape' || e.key === 'Backspace') { e.preventDefault(); handleTvDpad('back'); }
    else if (e.key.toLowerCase() === 'w' && state.tv.watching) { e.preventDefault(); openWatchPartyModal(); }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('global-search').focus(); $('global-search').select(); return; }
  if (e.key === 'F5') { e.preventDefault(); loadBootstrapAndHome(); return; }
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (state.view === 'watch') {
    const step = Number(state.config.seekSeconds || 10);
    if (e.key === ' ' || e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
      if (watchVid.paused) watchVid.play().catch(() => {}); else watchVid.pause();
    } else if (e.key.toLowerCase() === 'j') {
      if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
      watchVid.currentTime = Math.max(0, watchVid.currentTime - step);
    } else if (e.key.toLowerCase() === 'l') {
      if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
      watchVid.currentTime += step;
    } else if (e.key === 'ArrowLeft') {
      if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
      watchVid.currentTime = Math.max(0, watchVid.currentTime - Math.min(5, step));
    } else if (e.key === 'ArrowRight') {
      if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
      watchVid.currentTime += Math.min(5, step);
    }
    else if (e.key.toLowerCase() === 'm') { watchVid.muted = !watchVid.muted; }
    else if (e.key.toLowerCase() === 'c') { if (window.ScPlayerPro) window.ScPlayerPro.toggleSubtitleQuick(); }
    else if (e.key.toLowerCase() === 't') { if (window.ScPlayerPro) window.ScPlayerPro.toggleTheater(); }
    else if (e.key.toLowerCase() === 'i') { if (window.ScPlayerPro) window.ScPlayerPro.toggleStats(); }
    else if (e.key.toLowerCase() === 'f') { if (document.fullscreenElement) document.exitFullscreen(); else watchStage.requestFullscreen().catch(() => {}); }
  } else if (state.view === 'shorts') {
    if (e.key === 'ArrowUp') { e.preventDefault(); playShortAt(state.shortsIdx - 1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); playShortAt(state.shortsIdx + 1); }
  }
});

// ─── Windows Native Watch Party (サーバー主導クロック + HLS配信計測 + QR招待) ───
function winGetDeviceId() {
  let id = '';
  try { id = localStorage.getItem('sc_win_dev_id') || ''; } catch {}
  if (!id) {
    id = 'win_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    try { localStorage.setItem('sc_win_dev_id', id); } catch {}
  }
  return id;
}

function isWpGuestLocked() {
  return Boolean(state.wp.roomId && !state.wp.isHost);
}
window.scIsWpGuestLocked = isWpGuestLocked;

function wpGetClientId() {
  if (state.wp.clientId) return state.wp.clientId;
  state.wp.clientId = 'c_' + winGetDeviceId();
  return state.wp.clientId;
}

function wpGetHostToken(roomId) {
  try { return localStorage.getItem(`sc_win_wp_ht_${roomId}`) || ''; } catch { return ''; }
}

function wpSetHostToken(roomId, tok) {
  if (!roomId || !tok) return;
  try { localStorage.setItem(`sc_win_wp_ht_${roomId}`, tok); } catch {}
}

function wpGetInviteUrl(roomId = state.wp.roomId, vid = state.watchVideoId) {
  const base = String((state.config && state.config.serverUrl) || 'https://marumaru.tailbef534.ts.net').replace(/\/+$/, '');
  return `${base}/video/watch.html?id=${encodeURIComponent(vid || '')}&party=${encodeURIComponent(roomId || '')}`;
}

function wpBindStreamSid(sid) {
  const clean = String(sid || state.watchStreamSid || '').trim();
  if (!clean || !state.wp.roomId || !state.wp.connected) return;
  window.ScApp.wpSend({
    type: 'party_stream_bind',
    streamSid: clean,
    videoId: state.watchVideoId || '',
    deviceId: winGetDeviceId()
  });
}

function wpSendPing() {
  if (!state.wp.roomId || !state.wp.connected) return;
  window.ScApp.wpSend({
    type: 'party_ping',
    clientTs: Date.now(),
    lastRttMs: Math.round(state.wp.rttMs || 0)
  });
}

function wpStopTimers() {
  if (state.wp.pingTimer) { clearInterval(state.wp.pingTimer); state.wp.pingTimer = null; }
  if (state.wp.heartbeatTimer) { clearInterval(state.wp.heartbeatTimer); state.wp.heartbeatTimer = null; }
  if (state.wp.nudgeTimer) { clearTimeout(state.wp.nudgeTimer); state.wp.nudgeTimer = null; }
  if (state.wp.suppressTimer) { clearTimeout(state.wp.suppressTimer); state.wp.suppressTimer = null; }
}

function wpStartHostHeartbeat() {
  if (state.wp.heartbeatTimer) clearInterval(state.wp.heartbeatTimer);
  state.wp.heartbeatTimer = setInterval(() => {
    if (!state.wp.roomId || !state.wp.connected || state.wp.switchingVideo || !state.watchVideoId) return;
    if (state.wp.isHost) {
      wpEmitSync('heartbeat', false);
    } else if (state.wp.lastAuthState && state.watchMediaReadyOnce) {
      wpApplyRemoteSync({ ...state.wp.lastAuthState, force: false, reason: 'periodic_clock' });
    }
  }, 4500);
}

function wpComputeTargetTime(sync) {
  if (!sync) return 0;
  const rate = Number(sync.playbackRate) || 1;
  const basePos = Number.isFinite(Number(sync.anchorPosSec)) ? Number(sync.anchorPosSec) : (Number(sync.currentTime) || 0);
  const estServerNow = Date.now() + (state.wp.serverOffsetMs || 0);
  const refMs = Number(sync.anchorServerMs) || Number(sync.serverNowMs) || estServerNow;
  const elapsedSec = sync.playing ? Math.max(0, (estServerNow - refMs) / 1000) * rate : 0;
  return Math.max(0, basePos + elapsedSec);
}

function wpUpdateUi() {
  const joined = Boolean(state.wp.roomId);
  const locked = isWpGuestLocked();
  if (watchStage) watchStage.classList.toggle('wp-guest-locked', locked);
  if ($('watch-chapters-bar')) $('watch-chapters-bar').classList.toggle('wp-guest-locked', locked);
  const panel = $('wp-panel');
  const btn = $('btn-watch-party');
  if (panel) panel.style.display = joined ? 'block' : 'none';
  if (btn) {
    btn.classList.toggle('wp-active', joined);
    btn.textContent = joined ? `Watch Party (${Math.max(1, state.wp.memberCount)}人)` : 'Watch Party';
  }
  const rb = $('wp-role-badge');
  if (rb) {
    if (!joined) rb.textContent = '未参加';
    else if (!state.wp.connected) rb.textContent = '再接続中...';
    else rb.textContent = state.wp.isHost ? 'ホスト (操作権限)' : `ゲスト (${state.wp.hostName || 'ホスト'}と同期中)`;
  }
  const mc = $('wp-member-count');
  if (mc) mc.textContent = `${Math.max(1, state.wp.memberCount)}人参加中`;
  const resyncBtn = $('btn-wp-resync');
  if (resyncBtn) resyncBtn.style.display = (joined && !state.wp.isHost) ? 'inline-flex' : 'none';
  const driftEl = $('wp-drift-badge');
  if (driftEl && (!joined || state.wp.isHost)) driftEl.style.display = 'none';
}

function wpUpdateDriftBadge(driftSec, trackingSource = '') {
  const el = $('wp-drift-badge');
  if (!el || !state.wp.roomId || state.wp.isHost) return;
  el.style.display = 'inline-block';
  const absD = Math.abs(driftSec);
  const sign = driftSec >= 0 ? '+' : '-';
  const srvTag = trackingSource && trackingSource.includes('segment') ? ' · 配信計測' : '';
  el.textContent = absD < 0.25
    ? `同期中 (${sign}${absD.toFixed(2)}s · ${Math.round(state.wp.rttMs)}ms${srvTag})`
    : `補正中 (${sign}${absD.toFixed(2)}s${srvTag})`;
  el.className = absD < 0.35 ? 'wp-badge ok' : 'wp-badge warn';
}

function wpRenderMembers(members) {
  const bar = $('wp-members-bar');
  if (!bar) return;
  if (!Array.isArray(members) || members.length === 0) {
    bar.style.display = 'none';
    return;
  }
  bar.style.display = 'flex';
  bar.innerHTML = members.map((m) => {
    const canTransfer = state.wp.isHost && !m.isHost && m.id;
    return `<span class="wp-member-chip ${m.isHost ? 'host' : ''}">${m.isHost ? '★ ' : ''}${esc(m.name || 'ゲスト')}${canTransfer ? `<button type="button" data-wptransfer="${esc(m.id)}">権限譲渡</button>` : ''}</span>`;
  }).join('');
  bar.querySelectorAll('[data-wptransfer]').forEach((btn) => {
    btn.onclick = () => {
      if (!state.wp.isHost || !state.wp.connected) return;
      window.ScApp.wpSend({ type: 'party_transfer_host', targetMemberId: btn.dataset.wptransfer });
    };
  });
}

function wpAppendChat(name, text, isHost = false, ts = '') {
  const box = $('wp-chat-msgs');
  if (!box) return;
  const line = document.createElement('div');
  line.className = 'wp-chat-line';
  line.innerHTML = `<span class="wp-chat-author ${isHost ? 'host' : ''}">${esc(name || 'ゲスト')}</span><span>${esc(text || '')}</span>${ts ? `<span class="wp-chat-ts">${esc(ts)}</span>` : ''}`;
  box.appendChild(line);
  box.scrollTop = box.scrollHeight;
}

function wpEmitSync(reason = 'event', force = false, override = null) {
  if (!state.wp.roomId || !state.wp.isHost || !state.wp.connected || state.wp.suppressSync) return;
  if (state.wp.switchingVideo && !override) return;
  window.ScApp.wpSend({
    type: 'party_sync',
    videoId: (override && override.videoId) || state.watchVideoId || '',
    playing: (override && typeof override.playing === 'boolean') ? override.playing : !watchVid.paused,
    currentTime: (override && typeof override.currentTime === 'number') ? override.currentTime : (watchVid.currentTime || 0),
    playbackRate: (override && typeof override.playbackRate === 'number') ? override.playbackRate : (watchVid.playbackRate || 1),
    reason,
    force: Boolean(force)
  });
}

function wpApplyRemoteSync(msg) {
  if (state.wp.isHost) return;
  const nextAuth = {
    videoId: msg.videoId || state.watchVideoId || '',
    playing: Boolean(msg.playing),
    currentTime: Number(msg.currentTime) || 0,
    anchorPosSec: Number.isFinite(Number(msg.anchorPosSec)) ? Number(msg.anchorPosSec) : (Number(msg.currentTime) || 0),
    anchorServerMs: Number(msg.anchorServerMs) || Number(msg.serverNowMs) || (Date.now() + state.wp.serverOffsetMs),
    playbackRate: Number(msg.playbackRate) || 1,
    seq: Number(msg.seq) || 0,
    reason: String(msg.reason || 'server_clock'),
    trackingSource: String(msg.trackingSource || ''),
    force: Boolean(msg.force),
    type: String(msg.type || 'party_sync'),
    serverNowMs: Number(msg.serverNowMs) || (Date.now() + state.wp.serverOffsetMs)
  };
  state.wp.lastAuthState = nextAuth;

  // ホストが別動画を再生中、またはルームID単独参加時は自動で同じ動画を開く
  if (nextAuth.videoId && nextAuth.videoId !== state.watchVideoId) {
    state.wp.pendingSync = nextAuth;
    if (state.tv.active) {
      state.tv.watching = true;
      document.body.classList.add('tv-watching');
    }
    openVideo(nextAuth.videoId, '', { fromParty: true });
    return;
  }
  if (!state.watchMediaReadyOnce || state.wp.switchingVideo || state.view !== 'watch') {
    state.wp.pendingSync = nextAuth;
    return;
  }

  const isExplicitForce = Boolean(nextAuth.force) && (
    nextAuth.reason === 'seek' || nextAuth.reason === 'seeked' || nextAuth.reason === 'video_change' ||
    nextAuth.reason === 'video_ready' || nextAuth.reason === 'resync' || nextAuth.reason === 'server_segment_jump' ||
    nextAuth.reason === 'play' || nextAuth.reason === 'pause' || nextAuth.type === 'party_welcome'
  ) && (nextAuth.seq <= 0 || nextAuth.seq > state.wp.lastForceSeq || nextAuth.reason === 'resync' || nextAuth.type === 'party_welcome');

  if (!isExplicitForce && watchVid.readyState < 2) return;

  const hostRate = Math.max(0.25, Math.min(4, nextAuth.playbackRate));
  const targetTime = wpComputeTargetTime(nextAuth);
  const curTime = watchVid.currentTime || 0;
  const drift = targetTime - curTime;
  const absDrift = Math.abs(drift);
  wpUpdateDriftBadge(drift, nextAuth.trackingSource);

  state.wp.suppressSync = true;
  if (state.wp.suppressTimer) clearTimeout(state.wp.suppressTimer);
  if (state.wp.nudgeTimer) { clearTimeout(state.wp.nudgeTimer); state.wp.nudgeTimer = null; }
  try {
    const nowMs = Date.now();
    const cooldownOk = (nowMs - state.wp.lastHardSeekAt) >= 4000;
    const mustHardSeek = isExplicitForce || !nextAuth.playing || (absDrift >= 2.2 && cooldownOk);
    if (mustHardSeek) {
      if (isExplicitForce && nextAuth.seq > state.wp.lastForceSeq) state.wp.lastForceSeq = nextAuth.seq;
      if (absDrift >= 0.45 || !nextAuth.playing) {
        watchVid.currentTime = targetTime;
        state.wp.lastHardSeekAt = nowMs;
      }
      if (Math.abs((watchVid.playbackRate || 1) - hostRate) > 0.01) {
        watchVid.playbackRate = hostRate;
      }
    } else if (nextAuth.playing && absDrift >= 0.30) {
      const nudge = drift > 0 ? Math.min(hostRate * 1.06, 2.0) : Math.max(hostRate * 0.94, 0.5);
      watchVid.playbackRate = nudge;
      const holdMs = Math.min(2400, Math.max(600, Math.round((absDrift / 0.06) * 1000)));
      state.wp.nudgeTimer = setTimeout(() => {
        if (!state.wp.isHost && state.wp.lastAuthState) {
          state.wp.suppressSync = true;
          watchVid.playbackRate = state.wp.lastAuthState.playbackRate || 1;
          setTimeout(() => { state.wp.suppressSync = false; }, 140);
        }
      }, holdMs);
    } else if (Math.abs((watchVid.playbackRate || 1) - hostRate) > 0.01) {
      watchVid.playbackRate = hostRate;
    }

    if (nextAuth.playing && watchVid.paused) {
      watchVid.play().catch(() => {});
    } else if (!nextAuth.playing && !watchVid.paused) {
      watchVid.pause();
    }
  } finally {
    state.wp.suppressTimer = setTimeout(() => { state.wp.suppressSync = false; }, 500);
  }
}

function wpBindWatchPlayerEvents() {
  if (state.wp.playerBound) return;
  state.wp.playerBound = true;
  const onGuestBlocked = () => {
    if (!state.wp.roomId || state.wp.isHost || state.wp.suppressSync || state.wp.switchingVideo || !state.wp.lastAuthState) return;
    wpApplyRemoteSync({ ...state.wp.lastAuthState, force: true, reason: 'resync' });
    showToast('Watch Party: 操作はホストのみ可能です');
  };
  watchVid.addEventListener('play', () => {
    if (!state.wp.roomId || state.wp.switchingVideo) return;
    if (!state.wp.isHost) return onGuestBlocked();
    wpEmitSync('play', true);
  });
  watchVid.addEventListener('pause', () => {
    if (!state.wp.roomId || state.wp.switchingVideo) return;
    if (!state.wp.isHost) return onGuestBlocked();
    wpEmitSync('pause', true);
  });
  watchVid.addEventListener('seeked', () => {
    if (!state.wp.roomId || state.wp.switchingVideo) return;
    if (!state.wp.isHost) return onGuestBlocked();
    wpEmitSync('seeked', true);
  });
  watchVid.addEventListener('ratechange', () => {
    if (!state.wp.roomId || state.wp.switchingVideo) return;
    if (!state.wp.isHost) return;
    wpEmitSync('ratechange', false);
  });
}

async function wpConnectRoom(roomId) {
  const rid = String(roomId || '').trim();
  if (!rid) return;
  wpBindWatchPlayerEvents();
  wpStopTimers();
  state.wp.roomId = rid;
  state.wp.connected = false;
  state.wp.offsetSamples = [];
  state.wp.lastForceSeq = -1;
  state.wp.lastHardSeekAt = 0;
  state.wp.memberCount = 1;
  if ($('wp-chat-msgs')) $('wp-chat-msgs').innerHTML = '';
  wpUpdateUi();
  await window.ScApp.wpConnect();
}

function wpLeaveRoom(silent = false) {
  if (state.wp.roomId && state.wp.connected) {
    window.ScApp.wpSend({ type: 'party_leave' });
  }
  window.ScApp.wpDisconnect();
  wpStopTimers();
  state.wp.roomId = '';
  state.wp.isHost = false;
  state.wp.connected = false;
  state.wp.memberCount = 0;
  state.wp.members = [];
  state.wp.pendingSync = null;
  state.wp.lastAuthState = null;
  state.wp.switchingVideo = false;
  if ($('wp-members-bar')) $('wp-members-bar').style.display = 'none';
  if ($('modal-watch-party')) $('modal-watch-party').classList.remove('open');
  wpUpdateUi();
  if (!silent) showToast('Watch Party から退出しました');
}

async function wpCreateAndStart() {
  if (!state.watchVideoId) {
    showToast('まず再生する動画を開いてください');
    return;
  }
  const r = await window.ScApp.api('POST', '/api/watch-party', { videoId: state.watchVideoId });
  if (!r || !r.ok || !r.data || !r.data.roomId) {
    showToast((r && r.data && r.data.error) || 'Watch Party ルームの作成に失敗しました');
    return;
  }
  await wpConnectRoom(r.data.roomId);
  const url = wpGetInviteUrl(r.data.roomId, state.watchVideoId);
  window.ScApp.copyText(url);
  showToast('Watch Party 開始！招待URLをコピーしました');
  await openWatchPartyModal();
}

async function wpJoinFromInput(rawInput) {
  const txt = String(rawInput || '').trim();
  if (!txt) { showToast('ルームID または 招待URL を入力してください'); return; }
  let roomId = '';
  let targetVid = '';
  if (/^https?:\/\//i.test(txt) || txt.includes('party=')) {
    try {
      const u = new URL(/^https?:\/\//i.test(txt) ? txt : `https://dummy.local/${txt.replace(/^\/+/, '')}`);
      roomId = u.searchParams.get('party') || '';
      targetVid = u.searchParams.get('id') || '';
    } catch {
      const mP = txt.match(/[?&]party=([A-Za-z0-9_-]+)/);
      const mV = txt.match(/[?&]id=([A-Za-z0-9_-]+)/);
      if (mP) roomId = mP[1];
      if (mV) targetVid = mV[1];
    }
  } else {
    roomId = txt.replace(/[^A-Za-z0-9_-]/g, '');
  }
  if (!roomId) { showToast('有効なルームIDが見つかりませんでした'); return; }
  $('modal-watch-party').classList.remove('open');
  if (targetVid && targetVid !== state.watchVideoId) {
    state.wp.roomId = roomId;
    state.wp.isHost = false;
    if (state.tv.active) {
      state.tv.watching = true;
      document.body.classList.add('tv-watching');
    }
    openVideo(targetVid, '', { fromParty: true });
  }
  await wpConnectRoom(roomId);
  showToast(`Watch Party (${roomId}) に接続中...`);
}

async function openWatchPartyModal() {
  const modal = $('modal-watch-party');
  if (!modal) return;
  const activeBox = $('wp-modal-active');
  const idleBox = $('wp-modal-idle');
  if (state.wp.roomId) {
    activeBox.style.display = 'block';
    idleBox.style.display = 'none';
    const url = wpGetInviteUrl(state.wp.roomId, state.watchVideoId);
    $('wp-modal-room-id').textContent = state.wp.roomId;
    $('wp-modal-invite-url').value = url;
    $('wp-qr-box').innerHTML = '<div style="color:#64748b;font-size:12px;">QR生成中...</div>';
    modal.classList.add('open');
    const qr = await window.ScApp.wpMakeQr(url);
    $('wp-qr-box').innerHTML = (qr && qr.ok && qr.svg) ? qr.svg : '<div style="color:#ef4444;font-size:12px;">QR生成エラー</div>';
  } else {
    activeBox.style.display = 'none';
    idleBox.style.display = 'block';
    $('wp-modal-create-box').style.display = (state.view === 'watch' && state.watchVideoId) ? 'block' : 'none';
    $('wp-join-input').value = '';
    modal.classList.add('open');
    setTimeout(() => $('wp-join-input').focus(), 40);
  }
}

window.ScApp.onWpEvent((ev) => {
  if (!ev || !state.wp.roomId) return;
  if (ev.kind === 'open') {
    state.wp.connected = true;
    wpUpdateUi();
    wpSendPing();
    setTimeout(wpSendPing, 320);
    setTimeout(wpSendPing, 780);
    if (state.wp.pingTimer) clearInterval(state.wp.pingTimer);
    state.wp.pingTimer = setInterval(wpSendPing, 15000);
    const dn = (state.user && (state.user.display_name || state.user.username))
      ? `${state.user.display_name || state.user.username} (Windows)` : 'Windows PC';
    window.ScApp.wpSend({
      type: 'party_join',
      roomId: state.wp.roomId,
      clientId: wpGetClientId(),
      deviceId: winGetDeviceId(),
      streamSid: state.watchStreamSid || '',
      hostToken: wpGetHostToken(state.wp.roomId),
      browsing: !state.watchVideoId,
      videoId: state.watchVideoId || '',
      displayName: dn,
      playing: state.watchVideoId ? !watchVid.paused : false,
      currentTime: state.watchVideoId ? (watchVid.currentTime || 0) : 0,
      playbackRate: watchVid.playbackRate || 1
    });
  } else if (ev.kind === 'close') {
    state.wp.connected = false;
    if (state.wp.pingTimer) { clearInterval(state.wp.pingTimer); state.wp.pingTimer = null; }
    if (state.wp.heartbeatTimer) { clearInterval(state.wp.heartbeatTimer); state.wp.heartbeatTimer = null; }
    wpUpdateUi();
  } else if (ev.kind === 'message' && ev.data) {
    const msg = ev.data;
    if (msg.type === 'party_pong') {
      const now = Date.now();
      const rtt = Math.max(0, now - (msg.clientTs || now));
      const sampleOffset = (msg.serverNowMs || now) - (now - rtt / 2);
      state.wp.offsetSamples.push({ rtt, offset: sampleOffset });
      if (state.wp.offsetSamples.length > 7) state.wp.offsetSamples.shift();
      const best = state.wp.offsetSamples.slice().sort((a, b) => a.rtt - b.rtt)[0];
      if (best) {
        state.wp.serverOffsetMs = best.offset;
        state.wp.rttMs = best.rtt;
      }
    } else if (msg.type === 'party_welcome') {
      state.wp.myMemberId = msg.memberId || '';
      state.wp.isHost = Boolean(msg.isHost);
      state.wp.hostName = msg.hostName || '';
      if (state.wp.isHost && msg.hostToken) wpSetHostToken(state.wp.roomId, msg.hostToken);
      wpUpdateUi();
      if (state.wp.isHost) {
        wpStartHostHeartbeat();
      } else {
        wpStartHostHeartbeat();
        wpApplyRemoteSync({ ...msg, force: true, type: 'party_welcome' });
      }
    } else if (msg.type === 'party_sync') {
      if (!state.wp.isHost) {
        if (msg.rejected) showToast('Watch Party: 操作はホストのみ可能です');
        wpApplyRemoteSync(msg);
      }
    } else if (msg.type === 'party_members') {
      state.wp.memberCount = Number(msg.count) || (Array.isArray(msg.members) ? msg.members.length : 1);
      if (msg.hostName) state.wp.hostName = msg.hostName;
      state.wp.members = Array.isArray(msg.members) ? msg.members : [];
      if (msg.hostMemberId && state.wp.myMemberId) {
        const nextIsHost = msg.hostMemberId === state.wp.myMemberId;
        if (nextIsHost !== state.wp.isHost) {
          state.wp.isHost = nextIsHost;
          if (nextIsHost) wpStartHostHeartbeat();
          else if (state.wp.heartbeatTimer) { clearInterval(state.wp.heartbeatTimer); state.wp.heartbeatTimer = null; }
        }
      }
      wpUpdateUi();
      wpRenderMembers(state.wp.members);
    } else if (msg.type === 'party_promoted') {
      state.wp.isHost = true;
      if (msg.hostToken) wpSetHostToken(state.wp.roomId, msg.hostToken);
      wpStartHostHeartbeat();
      wpUpdateUi();
      showToast('Watch Party: ホスト権限を引き継ぎました');
    } else if (msg.type === 'party_demoted') {
      state.wp.isHost = false;
      state.wp.hostName = msg.hostName || state.wp.hostName;
      if (state.wp.heartbeatTimer) { clearInterval(state.wp.heartbeatTimer); state.wp.heartbeatTimer = null; }
      wpUpdateUi();
      window.ScApp.wpSend({ type: 'party_request_sync' });
      showToast('Watch Party: ゲストに切り替わりました');
    } else if (msg.type === 'party_chat') {
      wpAppendChat(msg.name, msg.message, Boolean(msg.isHost), msg.ts || '');
    } else if (msg.type === 'error' && msg.message) {
      showToast(msg.message);
    }
  }
});

if ($('nav-watch-party')) $('nav-watch-party').onclick = () => openWatchPartyModal();
if ($('btn-watch-party')) $('btn-watch-party').onclick = () => openWatchPartyModal();
if ($('hud-party')) $('hud-party').onclick = () => openWatchPartyModal();
if ($('btn-wp-qr')) $('btn-wp-qr').onclick = () => openWatchPartyModal();
if ($('btn-wp-copy')) $('btn-wp-copy').onclick = () => {
  window.ScApp.copyText(wpGetInviteUrl());
  showToast('Watch Party 招待URLをコピーしました');
};
if ($('btn-wp-resync')) $('btn-wp-resync').onclick = () => {
  window.ScApp.wpSend({ type: 'party_request_sync' });
  showToast('ホストの再生位置へ同期しました');
};
if ($('btn-wp-leave')) $('btn-wp-leave').onclick = () => wpLeaveRoom(false);
if ($('wp-chat-send')) $('wp-chat-send').onclick = () => {
  const inp = $('wp-chat-input');
  const txt = (inp && inp.value || '').trim();
  if (!txt || !state.wp.connected) return;
  window.ScApp.wpSend({ type: 'party_chat', message: txt });
  inp.value = '';
};
if ($('wp-chat-input')) $('wp-chat-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('wp-chat-send').click();
});
if ($('btn-wp-modal-close')) $('btn-wp-modal-close').onclick = () => $('modal-watch-party').classList.remove('open');
if ($('btn-wp-modal-create')) $('btn-wp-modal-create').onclick = () => wpCreateAndStart();
if ($('btn-wp-modal-join')) $('btn-wp-modal-join').onclick = () => wpJoinFromInput($('wp-join-input').value);
if ($('wp-join-input')) $('wp-join-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') wpJoinFromInput($('wp-join-input').value);
});
if ($('btn-wp-modal-copy')) $('btn-wp-modal-copy').onclick = () => {
  window.ScApp.copyText($('wp-modal-invite-url').value || wpGetInviteUrl());
  showToast('招待URLをコピーしました');
};
if ($('btn-wp-modal-leave')) $('btn-wp-modal-leave').onclick = () => wpLeaveRoom(false);

initApp();
