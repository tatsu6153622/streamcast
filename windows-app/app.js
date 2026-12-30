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
  winUserPlaybackMode: 'auto', // 'auto' | 'direct' | 'hls' (ユーザー明示選択を絶対優先)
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
  if (!state.watchVideoId || state.view === 'watch' || state.view === 'shorts' || state.view === 'live' || state.tv.active) {
    hideWatchMiniDock();
    return;
  }
  if (!showIfEligible && !document.body.classList.contains('has-watch-mini')) return;
  const v = state.watchMeta || {};
  if ($('wmini-title')) $('wmini-title').textContent = v.title || $('watch-title').textContent || '再生中';
  const parts = [];
  if (v.uploaderName) parts.push(v.uploaderName);
  if (state.wp.roomId) parts.push(`同時視聴 ${state.wp.memberCount || 1}人`);
  if (watchVid.paused) parts.push('一時停止中');
  if ($('wmini-sub')) $('wmini-sub').textContent = parts.join(' · ') || '再生中';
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
function linkifyDescriptionHtml(rawText, maxUrlLen = 34) {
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
      const compact = rawUrl.replace(/^https?:\/\/(?:www\.)?/i, '');
      const display = compact.length > maxUrlLen ? `${compact.slice(0, maxUrlLen - 1)}…` : compact;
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
  const prevView = state.view;
  if (pushHistory && prevView && prevView !== name) {
    state.history.push(prevView);
    if (state.history.length > 30) state.history.shift();
  }
  if (prevView === 'shorts' && name !== 'shorts') pauseShorts();
  if (prevView === 'live' && name !== 'live') stopLivePlayer();

  // state.view を先に更新することで、どの画面へ遷移しても下部再生中バー (mini-dock) が確実に表示される
  state.view = name;
  if (name === 'shorts' || name === 'live') {
    if (state.watchVideoId) stopWatchPlayback(false);
    hideWatchMiniDock();
  } else if (name === 'watch') {
    hideWatchMiniDock();
  } else if (state.watchVideoId && !watchVid.ended && !state.tv.active) {
    updateWatchMiniDock(true);
  } else {
    hideWatchMiniDock();
  }

  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  document.querySelectorAll('.nav-item[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $('btn-back').disabled = state.history.length === 0;
  $('app-main').scrollTop = 0;

  if (name === 'shorts') ensureShortsLoaded();
  if (name === 'live') loadLiveTab();
  if (name === 'music') {
    // 動画再生中 (または Watch Party 参加中) にサイドバーの「音楽」へ切り替えた場合も、現在位置を引き継いでシームレスに音楽再生へ移行する
    const hasActiveWatchToHandoff = Boolean(
      state.watchVideoId && state.watchMeta && watchVid && !watchVid.ended &&
      ((!watchVid.paused) || (state.wp.roomId && (!state.audioVideoId || state.audioVideoId !== state.watchVideoId)))
    );
    if (hasActiveWatchToHandoff) {
      const v = state.watchMeta;
      const isWpGuest = Boolean(state.wp.roomId && !state.wp.isHost);
      const posSec = (isWpGuest && state.wp.lastAuthState && state.wp.lastAuthState.videoId === v.id)
        ? wpComputeTargetTime(state.wp.lastAuthState)
        : getCurrentWatchPositionSec();
      const shouldPlay = (isWpGuest && state.wp.lastAuthState && state.wp.lastAuthState.videoId === v.id)
        ? Boolean(state.wp.lastAuthState.playing)
        : !watchVid.paused;
      hideWatchMiniDock();
      playTrackInMusicPlayer({
        videoId: v.id,
        title: v.title,
        artist: v.uploaderName || 'StreamCast',
        thumbnailUrl: resolveImg(v.id, v.thumbnailUrl || v.thumbnail),
        positionSec: posSec
      }, false, { autoPlay: shouldPlay, fromPartyModeSwitch: Boolean(state.wp.roomId) });
    } else {
      renderMusicView();
    }
  }
  if (name === 'offline') refreshOfflineView();
  if (name === 'library') renderLibraryView();
  if (name === 'studio') loadStudioVideos();
  if (name === 'remote') renderRemoteCastList();
  if (name === 'friends') loadFriendsView();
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
  if (state.user) {
    if (window.ScPlayerPro) window.ScPlayerPro.syncFromServer();
    if (window.ScAudioDsp) window.ScAudioDsp.syncFromServer();
  }
  if (window.ScApp && window.ScApp.onAuthExpired) {
    window.ScApp.onAuthExpired(() => handleSessionExpired('セッションの有効期限が切れました。再ログインしてください'));
  }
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

let _bootstrapInFlight = null;
let _lastAuthExpiredNoticeAt = 0;

async function handleSessionExpired(msg = 'セッションが無効になりました。再ログインしてください') {
  const hadSession = Boolean(state.user || (state.config && state.config.authToken));
  state.user = null;
  if (state.config) {
    state.config.authToken = '';
    state.config.cachedUser = null;
  }
  try { await window.ScApp.saveConfig({ authToken: '', cachedUser: null }); } catch {}
  renderUserPill();
  const now = Date.now();
  if (hadSession && (now - _lastAuthExpiredNoticeAt) > 15000) {
    _lastAuthExpiredNoticeAt = now;
    showToast(msg);
    if ($('modal-login') && !$('modal-login').classList.contains('open')) {
      openLoginModal();
      if ($('login-err')) $('login-err').textContent = msg;
    }
  }
}

async function loadBootstrapAndHome() {
  if (_bootstrapInFlight) return _bootstrapInFlight;
  _bootstrapInFlight = (async () => {
    try {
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
          renderUserPill();
        } else if (state.config && state.config.authToken) {
          // サーバー応答で未認証 (パスワード変更・トークン失効等) の場合は旧トークンを確実に破棄し再ログインへ誘導
          await handleSessionExpired('セッションの有効期限が切れました（パスワード変更等）。再ログインしてください');
        } else {
          state.user = null;
          renderUserPill();
        }
      }

      if (homeRes && homeRes.ok && homeRes.data) {
        state.home = homeRes.data;
        renderHome();
        renderLiveGrid();
        renderLibraryView();
      } else {
        $('home-sections').innerHTML = `<div class="panel-card" style="text-align:center;color:#94a3b8;">サーバー (${esc(state.config.serverUrl)}) に接続できません。アプリ設定から接続を確認するか、オフライン保存タブをご利用ください。</div>`;
      }
    } finally {
      _bootstrapInFlight = null;
    }
  })();
  return _bootstrapInFlight;
}

function renderUserPill() {
  const el = $('user-pill');
  if (state.user) {
    const img = state.user.iconUrl ? `<img class="user-avatar-sm" src="${esc(proxyImgUrl(state.user.iconUrl))}" onerror="this.style.display='none'" alt="">` : '';
    el.innerHTML = `${img}<span>${esc(state.user.display_name || state.user.username)}</span>`;
    el.classList.add('accent');
    if (window.ScApp && window.ScApp.presenceStart) {
      window.ScApp.presenceStart();
      refreshWinFriendsBadge();
    }
  } else {
    el.textContent = 'ログイン';
    el.classList.remove('accent');
    if (window.ScApp && window.ScApp.presenceStop) window.ScApp.presenceStop();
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
    if ((h.continueWatching || []).length) secs.push({ title: '続けて視聴', isContinue: true, items: h.continueWatching.map((c) => ({ ...c, _isContinue: true })) });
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
  const removeBtn = item._isContinue
    ? `<button type="button" class="v-cont-del" data-delprog="${esc(item.id)}" title="続けて視聴から削除" style="position:absolute;top:6px;right:6px;width:24px;height:24px;border-radius:999px;border:1px solid rgba(255,255,255,.22);background:rgba(7,11,20,.82);color:#e2e8f0;font-size:13px;line-height:1;cursor:pointer;z-index:4;">×</button>`
    : '';
  return `
    <article class="v-card" data-kind="${kind}" data-id="${esc(item.id)}" data-title="${esc(item.title)}">
      <div class="v-thumb-box">
        <img class="v-thumb" src="${esc(thumb)}" loading="lazy" onerror="scWinImgErr(this, '${esc(fbThumb)}')" alt="">
        ${watchedPill}
        ${removeBtn}
        ${badge}
        ${prog}
      </div>
      <div class="v-title">${esc(item.title)}</div>
      <div class="v-meta">${esc(meta)}</div>
    </article>
  `;
}

function bindCards(root) {
  root.querySelectorAll('.v-cont-del').forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const vid = btn.dataset.delprog;
      if (!vid) return;
      const card = btn.closest('.v-card');
      if (card) card.style.opacity = '0.35';
      await window.ScApp.api('DELETE', `/api/app/videos/${encodeURIComponent(vid)}/progress`);
      if (state.home && Array.isArray(state.home.continueWatching)) {
        state.home.continueWatching = state.home.continueWatching.filter((x) => x.id !== vid);
      }
      if (card) card.remove();
      showToast('「続けて視聴」から削除しました');
    };
  });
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
  state.watchWantPlay = true;
  $('hud-play').innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
  $('hud-center-badge').classList.remove('show');
  showWatchHudTemporarily();
  syncDesktopMediaSessionPosition(true);
  updateWatchMiniDock(false);
});
watchVid.addEventListener('pause', () => {
  // 映像が実際に読み込まれた上での一時停止のみ watchWantPlay を解除（読み込み失敗・真っ暗時の自動復帰を妨げない）
  if (watchVid.readyState >= 2 && watchVid.videoWidth > 0 && !watchVid.ended && !(state.wp.roomId && !state.wp.isHost && state.wp.lastAuthState && state.wp.lastAuthState.playing)) {
    state.watchWantPlay = false;
  }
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
let winDirectDualAudioEl = null;
let winDirectDualAudioCleanup = null;
let winCompatMode = false;
let winCompatBaseSec = 0;
let winCompatKnownDur = 0;
let winCompatUrlRaw = '';
let winCompatHeaders = null;

function stopWinDirectDualAudio() {
  if (typeof winDirectDualAudioCleanup === 'function') {
    try { winDirectDualAudioCleanup(); } catch {}
  }
  winDirectDualAudioCleanup = null;
  if (winDirectDualAudioEl) {
    try { winDirectDualAudioEl.pause(); } catch {}
    try { winDirectDualAudioEl.removeAttribute('src'); winDirectDualAudioEl.load(); } catch {}
    winDirectDualAudioEl = null;
  }
}

function getWinPlaybackTime() {
  return (winCompatMode ? winCompatBaseSec : 0) + (watchVid.currentTime || 0);
}

function getWinPlaybackDuration() {
  const metaDur = Number(state.watchMeta && state.watchMeta.duration) || 0;
  if (winCompatMode) return winCompatKnownDur || metaDur || watchVid.duration || 0;
  const vDur = Number(watchVid.duration) || 0;
  return (isFinite(vDur) && vDur > 0) ? vDur : metaDur;
}

async function seekWinPlayerTo(targetSec) {
  const dur = getWinPlaybackDuration();
  const clamped = Math.max(0, dur > 0 ? Math.min(dur - 0.5, targetSec) : targetSec);
  if (winCompatMode && winCompatUrlRaw) {
    const wasPlaying = !watchVid.paused;
    winCompatBaseSec = Math.floor(clamped);
    const nextUrl = winCompatBaseSec > 0 ? `${winCompatUrlRaw}&t=${winCompatBaseSec}` : winCompatUrlRaw;
    const proxied = await window.ScApp.prepareStreamProxy(winCompatHeaders || {}, nextUrl);
    watchVid.src = proxied;
    watchVid.onloadedmetadata = () => {
      watchVid.playbackRate = Number(state.config.defaultSpeed || 1);
      if (wasPlaying) watchVid.play().catch(() => {});
    };
    return;
  }
  watchVid.currentTime = clamped;
}

watchVid.addEventListener('timeupdate', () => {
  const cur = getWinPlaybackTime();
  const dur = getWinPlaybackDuration();
  $('hud-time').textContent = `${fmtDur(cur)} / ${fmtDur(dur)}`;
  if (dur > 0) {
    const pct = `${Math.min(100, (cur / dur) * 100)}%`;
    $('hud-seek-played').style.width = pct;
    if ($('wmini-prog-fill')) $('wmini-prog-fill').style.width = pct;
    if (watchVid.buffered.length > 0) {
      const bufEnd = (winCompatMode ? winCompatBaseSec : 0) + watchVid.buffered.end(watchVid.buffered.length - 1);
      $('hud-seek-buf').style.width = `${Math.min(100, (bufEnd / dur) * 100)}%`;
    }
  }
  syncDesktopMediaSessionPosition(false);
});

$('hud-seek-wrap').addEventListener('click', (e) => {
  if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
  const rect = e.currentTarget.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const dur = getWinPlaybackDuration();
  if (dur > 0) seekWinPlayerTo(ratio * dur);
});
$('hud-play').onclick = () => {
  if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
  if (watchVid.paused) watchVid.play().catch(() => {}); else watchVid.pause();
};
$('hud-back10').onclick = () => {
  if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
  seekWinPlayerTo(Math.max(0, getWinPlaybackTime() - Number(state.config.seekSeconds || 10)));
};
$('hud-fwd10').onclick = () => {
  if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
  seekWinPlayerTo(getWinPlaybackTime() + Number(state.config.seekSeconds || 10));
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
  stopWinDirectDualAudio();
  winCompatMode = false;
  winCompatBaseSec = 0;
  winCompatKnownDur = 0;
  winCompatUrlRaw = '';
  winCompatHeaders = null;
  watchVid.pause();
  if (state.watchHls) { state.watchHls.destroy(); state.watchHls = null; }
  if (clearSrc) { watchVid.removeAttribute('src'); watchVid.load(); }
}

let wpGuardPendingPlay = null;
function maybePromptWpSwitchGuard(targetVideoId, onLeaveAndPlay, opts = {}) {
  if (!state.wp.roomId || opts.fromParty || opts.bypassPartyGuard) return false;
  if (targetVideoId && targetVideoId === state.watchVideoId && !opts.isOffline) {
    // 音楽モード等から動画へ戻る際に watchVid が停止済みならそのまま再読み込みさせる
    const watchStopped = Boolean(opts.forceReload || (!watchVid.src && !state.watchHls));
    if (!watchStopped) {
      if (state.view !== 'watch') showView('watch');
      return true;
    }
    return false;
  }
  // ホスト権限を持っている場合は警告を出さず、そのまま Watch Party 全体の動画をシームレスに切り替える
  if (state.wp.isHost && !opts.isOffline) {
    return false;
  }
  // ゲスト(操作権限なし)またはオフライン再生切替時のみ確認ダイアログを表示
  const modal = $('modal-wp-guard');
  if (!modal) return false;
  const curTitle = (state.watchMeta && state.watchMeta.title) || $('watch-title').textContent || '視聴中の動画';
  $('wpg-title').textContent = !state.wp.isHost
    ? 'ウォッチパーティーに参加中です（操作権限なし）'
    : 'ウォッチパーティーに参加中です';
  $('wpg-msg').textContent = !state.wp.isHost
    ? `現在「${curTitle}」を同時視聴中です。別の動画を再生するにはウォッチパーティーから退出する必要があります。どうしますか？`
    : `オフライン動画を再生するにはウォッチパーティーから退出する必要があります。どうしますか？`;
  wpGuardPendingPlay = onLeaveAndPlay;
  modal.classList.add('open');
  return true;
}

async function openVideo(videoId, hintTitle = '', opts = {}) {
  if (maybePromptWpSwitchGuard(videoId, () => openVideo(videoId, hintTitle, { ...opts, bypassPartyGuard: true }), opts)) {
    return;
  }
  const hostSwitchingPartyVideo = Boolean(state.wp.roomId && state.wp.isHost && !opts.fromParty && videoId && videoId !== state.watchVideoId);
  showView('watch');
  stopWatchPlayback(true);
  state.watchVideoId = videoId;
  state.watchStreamSid = '';
  state.watchMediaReadyOnce = false;
  state.watchOpRange = null;
  if (state.wp.roomId) state.wp.switchingVideo = true;
  if (hostSwitchingPartyVideo && state.wp.connected) {
    window.ScApp.wpSend({
      type: 'party_sync',
      videoId,
      playing: true,
      currentTime: 0,
      playbackRate: watchVid.playbackRate || 1,
      reason: 'video_change',
      force: true
    });
    showToast('Watch Party の動画を切り替えました');
  }
  if (window.ScApp && window.ScApp.presenceUpdateActivity) {
    window.ScApp.presenceUpdateActivity({
      type: state.wp.roomId ? 'watchparty' : 'watching',
      videoId,
      videoTitle: hintTitle || ''
    });
  }
  $('btn-op-skip').classList.remove('show');
  $('watch-title').textContent = hintTitle || '読み込み中...';
  $('watch-sub').textContent = '';
  setWatchDescription('');
  $('watch-comments-list').innerHTML = '';
  $('watch-related-list').innerHTML = '';
  $('hud-seek-played').style.width = '0%';
  $('hud-seek-buf').style.width = '0%';

  const res = await window.ScApp.api('POST', `/api/app/videos/${encodeURIComponent(videoId)}/playback-bundle`, { deviceId: winGetDeviceId() });
  if (!res || !res.ok || !res.data || !res.data.playback) {
    state.wp.switchingVideo = false;
    state.watchWantPlay = true;
    showToast((res && res.data && res.data.error) || '動画の読み込みに失敗しました（自動再接続します）');
    triggerWinPlaybackSelfHeal(videoId, 'bundle_failed');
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
    setWatchDescription(cleanDesc);
    if (aiNoteEl) aiNoteEl.style.display = (Number(v.ai_generated) === 1 || hasLegacyAi) ? 'block' : 'none';
  } else {
    setWatchDescription('');
    if (aiNoteEl) aiNoteEl.style.display = 'none';
  }
  if (window.ScAudioDsp && bundle.playerSettings && bundle.playerSettings.audioDsp) {
    window.ScAudioDsp.saveConfig(bundle.playerSettings.audioDsp, { emit: true, persist: true, syncServer: false });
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
  state.watchWantPlay = !isPartyGuestLoad || Boolean(state.wp.lastAuthState && state.wp.lastAuthState.playing);
  state.watchLoadStartedAt = Date.now();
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
  let directPlayUrlRaw = pb.directPlayUrl || '';
  let directCompatUrlRaw = pb.directCompatUrl || '';
  if (!directPlayUrlRaw && pb.hlsMasterUrl && videoId) {
    try {
      const uHls = new URL(pb.hlsMasterUrl);
      const stP = uHls.searchParams.get('st') || '';
      const baseOrigin = `${uHls.origin}/video/stream/${encodeURIComponent(videoId)}/direct.mp4`;
      directPlayUrlRaw = stP ? `${baseOrigin}?st=${encodeURIComponent(stP)}` : baseOrigin;
      directCompatUrlRaw = stP ? `${baseOrigin}?compat=1&st=${encodeURIComponent(stP)}` : `${baseOrigin}?compat=1`;
    } catch {}
  }
  const directAudioUrlRaw = pb.directAudioUrl || '';
  const directSizeBytes = Number(pb.directSizeBytes || 0);
  const srcAudioCodec = String((pb.audioMeta && pb.audioMeta.codec) || '').toLowerCase();
  const durHint = Number(v.duration) || 0;
  const origH = Number(v.origHeight || v.orig_height || 1080) || 1080;
  state.watchHasDirectSource = Boolean(directPlayUrlRaw);
  state.watchIsDirectPlay = false;
  state.watchAvailableHeights = [2160, 1440, 1080, 720, 480, 360].filter((h) => h <= origH + 20);
  const initialResumeAt = !isPartyGuestLoad
    ? (targetStartSec > 0 ? targetStartSec : (bundle.resumePositionSec > 3 && (!durHint || bundle.resumePositionSec < durHint - 6) ? bundle.resumePositionSec : 0))
    : 0;
  if (!isPartyGuestLoad && targetStartSec <= 0 && initialResumeAt >= 10) {
    showWinResumePill(initialResumeAt);
  } else {
    hideWinResumePill();
  }

  const startWinDirectPlay = async (resumeAtSec, autoPlay, reasonMsg, forceCompatStream = false) => {
    stopWinDirectDualAudio();
    if (state.watchHls) {
      try { state.watchHls.destroy(); } catch {}
      state.watchHls = null;
    }
    state.watchIsDirectPlay = true;
    const canEac3 = typeof watchVid.canPlayType === 'function' && watchVid.canPlayType('audio/mp4; codecs="ec-3"') !== '';
    const isHugeMp4 = directSizeBytes >= 400 * 1024 * 1024;
    const needCompat = Boolean(forceCompatStream || isHugeMp4 || (srcAudioCodec && !['aac', 'mp3', 'opus'].includes(srcAudioCodec) && !canEac3));
    const useDualAudio = Boolean(needCompat && directAudioUrlRaw && !isHugeMp4 && !forceCompatStream);

    if (useDualAudio) {
      // 映像: direct.mp4 (Range・全体長・CPU 0%) + 音声: audio.m4a (Range・同期・CPU 0%)
      winCompatMode = false;
      winCompatBaseSec = 0;
      winCompatKnownDur = durHint;
      winCompatUrlRaw = '';
      winCompatHeaders = null;
      const proxiedVideo = await window.ScApp.prepareStreamProxy(pb.headers || {}, directPlayUrlRaw);
      const proxiedAudio = await window.ScApp.proxyUrl(directAudioUrlRaw);
      const aud = new Audio();
      aud.preload = 'auto';
      aud.src = proxiedAudio;
      aud.volume = watchVid.volume;
      aud.muted = watchVid.muted;
      winDirectDualAudioEl = aud;

      const syncTime = () => {
        try {
          const t = watchVid.currentTime || 0;
          if (isFinite(t) && Math.abs((aud.currentTime || 0) - t) > 0.14) aud.currentTime = t;
        } catch {}
      };
      const onPlay = () => {
        syncTime();
        aud.playbackRate = watchVid.playbackRate || 1;
        aud.volume = watchVid.volume;
        aud.muted = watchVid.muted;
        aud.play().catch(() => {});
      };
      const onPlaying = () => {
        syncTime();
        aud.playbackRate = watchVid.playbackRate || 1;
        if (aud.paused) aud.play().catch(() => {});
      };
      const onPause = () => { try { aud.pause(); } catch {} };
      const onSeek = () => { try { aud.currentTime = watchVid.currentTime || 0; } catch {} };
      const onRate = () => { aud.playbackRate = watchVid.playbackRate || 1; };
      const onVol = () => { aud.volume = watchVid.volume; aud.muted = watchVid.muted; };
      const onTime = () => {
        if (!watchVid.paused && !aud.paused && Math.abs((aud.currentTime || 0) - (watchVid.currentTime || 0)) > 0.10) {
          try { aud.currentTime = watchVid.currentTime || 0; } catch {}
        }
      };
      const onVidErr = () => {
        stopWinDirectDualAudio();
        startWinDirectPlay(watchVid.currentTime || resumeAtSec, !watchVid.paused || autoPlay, '', true);
      };

      watchVid.addEventListener('play', onPlay);
      watchVid.addEventListener('playing', onPlaying);
      watchVid.addEventListener('pause', onPause);
      watchVid.addEventListener('waiting', onPause);
      watchVid.addEventListener('ended', onPause);
      watchVid.addEventListener('seeking', onSeek);
      watchVid.addEventListener('seeked', onSeek);
      watchVid.addEventListener('ratechange', onRate);
      watchVid.addEventListener('volumechange', onVol);
      watchVid.addEventListener('timeupdate', onTime);
      watchVid.addEventListener('error', onVidErr, { once: true });

      winDirectDualAudioCleanup = () => {
        watchVid.removeEventListener('play', onPlay);
        watchVid.removeEventListener('playing', onPlaying);
        watchVid.removeEventListener('pause', onPause);
        watchVid.removeEventListener('waiting', onPause);
        watchVid.removeEventListener('ended', onPause);
        watchVid.removeEventListener('seeking', onSeek);
        watchVid.removeEventListener('seeked', onSeek);
        watchVid.removeEventListener('ratechange', onRate);
        watchVid.removeEventListener('volumechange', onVol);
        watchVid.removeEventListener('timeupdate', onTime);
        watchVid.removeEventListener('error', onVidErr);
      };

      watchVid.src = proxiedVideo;
      watchVid.onloadedmetadata = () => {
        if (resumeAtSec > 0.5) {
          try { watchVid.currentTime = resumeAtSec; aud.currentTime = resumeAtSec; } catch {}
        }
        watchVid.playbackRate = Number(state.config.defaultSpeed || 1);
        aud.playbackRate = watchVid.playbackRate;
        try { if (window.ScAudioDsp) window.ScAudioDsp.attach(aud); } catch {}
        if (autoPlay && !isPartyGuestLoad) watchVid.play().catch(() => {});
        finishPartyLoad();
      };
      if (window.ScPlayerPro && window.ScPlayerPro.refreshQualityUi) window.ScPlayerPro.refreshQualityUi();
      if (reasonMsg) showToast(reasonMsg);
      return;
    }

    winCompatMode = Boolean(needCompat && directCompatUrlRaw);
    winCompatBaseSec = winCompatMode ? Math.floor(Math.max(0, resumeAtSec)) : 0;
    winCompatKnownDur = durHint;
    winCompatUrlRaw = winCompatMode ? `${directCompatUrlRaw}&fast=1` : '';
    winCompatHeaders = winCompatMode ? (pb.headers || {}) : null;

    let targetDirect = winCompatMode ? winCompatUrlRaw : directPlayUrlRaw;
    if (winCompatMode && winCompatBaseSec > 0) targetDirect += `&t=${winCompatBaseSec}`;
    const proxiedDirect = await window.ScApp.prepareStreamProxy(pb.headers || {}, targetDirect);
    watchVid.onerror = () => {
      if (state.watchVideoId !== videoId || !state.watchIsDirectPlay) return;
      triggerWinPlaybackSelfHeal(videoId, 'direct_error');
    };
    watchVid.src = proxiedDirect;
    watchVid.onloadedmetadata = () => {
      if (!winCompatMode && resumeAtSec > 0.5) {
        try { watchVid.currentTime = resumeAtSec; } catch {}
      }
      watchVid.playbackRate = Number(state.config.defaultSpeed || 1);
      if (autoPlay && !isPartyGuestLoad) watchVid.play().catch(() => {});
      finishPartyLoad();
    };
    if (window.ScPlayerPro && window.ScPlayerPro.refreshQualityUi) window.ScPlayerPro.refreshQualityUi();
    if (reasonMsg) showToast(reasonMsg);
  };

  const startWinHlsPlayback = async (resumeAtSec, autoPlay, targetHeight = -1) => {
    stopWinDirectDualAudio();
    winCompatMode = false;
    winCompatBaseSec = 0;
    winCompatKnownDur = 0;
    winCompatUrlRaw = '';
    winCompatHeaders = null;
    state.watchIsDirectPlay = false;
    if (state.watchHls) {
      try { state.watchHls.destroy(); } catch {}
      state.watchHls = null;
    }
    const freshProxiedMaster = await window.ScApp.prepareStreamProxy(pb.headers || {}, pb.hlsMasterUrl);
    if (window.Hls && Hls.isSupported()) {
      const hls = new Hls({ lowLatencyMode: false, maxBufferLength: 30, enableWorker: true });
      state.watchHls = hls;
      hls.loadSource(freshProxiedMaster);
      hls.attachMedia(watchVid);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (targetHeight > 0 && Array.isArray(hls.levels)) {
          const matchIdx = hls.levels.findIndex((lv) => lv.height === targetHeight);
          if (matchIdx >= 0) hls.currentLevel = matchIdx;
          else applyDesktopQualityCap(hls);
        } else {
          applyDesktopQualityCap(hls);
        }
        if (!isPartyGuestLoad && resumeAtSec > 0.5) {
          watchVid.currentTime = resumeAtSec;
        }
        watchVid.playbackRate = Number(state.config.defaultSpeed || 1);
        if (autoPlay && !isPartyGuestLoad) {
          watchVid.play().catch(() => {});
        }
        if (window.ScPlayerPro && window.ScPlayerPro.refreshQualityUi) window.ScPlayerPro.refreshQualityUi();
        finishPartyLoad();
      });
      let winStream403Recoveries = 0;
      let winStreamNetErrors = 0;
      let winStreamRecovering = false;
      const switchWinToDirectPlay = async (reasonMsg) => {
        if (!directPlayUrlRaw || winStreamRecovering) return false;
        winStreamRecovering = true;
        const resumeAt = Math.max(0, getWinPlaybackTime());
        const wasPlaying = !watchVid.paused;
        try { hls.destroy(); } catch {}
        if (state.watchHls === hls) state.watchHls = null;
        await startWinDirectPlay(resumeAt, wasPlaying || !isPartyGuestLoad, reasonMsg || 'ダイレクト再生 (無変換) に切り替えました');
        return true;
      };
      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (!data) return;
        const respCode = Number(data.response && data.response.code || 0);
        if (respCode === 403 && state.watchVideoId && !winStreamRecovering && winStream403Recoveries < 2) {
          winStream403Recoveries++;
          winStreamRecovering = true;
          const resumeAt = Math.max(0, getWinPlaybackTime());
          const curVid = state.watchVideoId;
          const curTitle = (state.watchMeta && state.watchMeta.title) || '';
          try { hls.destroy(); } catch {}
          if (state.watchHls === hls) state.watchHls = null;
          setTimeout(() => {
            if (state.watchVideoId === curVid) {
              openVideo(curVid, curTitle, { startSec: resumeAt, fromParty: Boolean(state.wp.roomId), bypassPartyGuard: true });
            }
          }, 450);
          return;
        }
        if (data.fatal) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            winStreamNetErrors++;
            const isSlowCode = respCode === 404 || respCode === 502 || respCode === 503 || respCode === 504 || data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT;
            if (state.winUserPlaybackMode === 'auto' && directPlayUrlRaw && (isSlowCode || winStreamNetErrors >= 2)) {
              switchWinToDirectPlay('変換待機中のためダイレクト再生 (無変換) に切り替えました');
              return;
            }
            if (winStreamNetErrors >= 3) {
              triggerWinPlaybackSelfHeal(videoId, 'hls_net_fatal');
              return;
            }
            hls.startLoad();
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
            winStreamNetErrors++;
            if (winStreamNetErrors >= 3) {
              triggerWinPlaybackSelfHeal(videoId, 'hls_media_fatal');
            }
          } else {
            triggerWinPlaybackSelfHeal(videoId, 'hls_fatal');
          }
        }
      });
    } else {
      watchVid.src = freshProxiedMaster;
      if (autoPlay && !isPartyGuestLoad) watchVid.play().catch(() => {});
      finishPartyLoad();
    }
  };

  window.scWinSwitchToDirectPlay = async () => {
    if (!directPlayUrlRaw) { showToast('この動画はダイレクト再生に非対応です'); return; }
    state.winUserPlaybackMode = 'direct';
    const curAt = Math.max(0, getWinPlaybackTime());
    const wasPlaying = !watchVid.paused;
    await startWinDirectPlay(curAt, wasPlaying || !isPartyGuestLoad, 'ダイレクト再生 (無変換・即時) に切り替えました');
    if (state.wp.roomId && state.wp.connected) window.ScApp.wpSend({ type: 'party_mode', playbackMode: 'direct' });
  };
  window.scWinSwitchToHlsQuality = async (targetHeight = -1, levelIndex = null) => {
    const h = Number(targetHeight);
    state.winUserPlaybackMode = h > 0 ? 'hls' : 'auto';
    if (!state.watchIsDirectPlay && state.watchHls) {
      if (levelIndex !== null && levelIndex !== undefined) {
        state.watchHls.currentLevel = Number(levelIndex);
      } else if (h <= 0) {
        state.watchHls.currentLevel = -1;
      } else {
        const idx = (state.watchHls.levels || []).findIndex((lv) => lv.height === h);
        if (idx >= 0) state.watchHls.currentLevel = idx;
      }
      if (window.ScPlayerPro && window.ScPlayerPro.refreshQualityUi) window.ScPlayerPro.refreshQualityUi();
      showToast(h > 0 ? `${h}p に切り替えました` : '自動画質 (HLS) に切り替えました');
      return;
    }
    const curAt = Math.max(0, getWinPlaybackTime());
    const wasPlaying = !watchVid.paused;
    await startWinHlsPlayback(curAt, wasPlaying || !isPartyGuestLoad, h);
    if (state.wp.roomId && state.wp.connected) window.ScApp.wpSend({ type: 'party_mode', playbackMode: 'video' });
    showToast(h > 0 ? `${h}p に切り替えました` : '自動画質 (HLS) に切り替えました');
  };

  const wantDirectStart = state.winUserPlaybackMode === 'direct'
    ? Boolean(directPlayUrlRaw)
    : (state.winUserPlaybackMode === 'hls' ? false : Boolean(pb.preferDirectPlay && directPlayUrlRaw));
  if (wantDirectStart) {
    await startWinDirectPlay(initialResumeAt, !isPartyGuestLoad, 'ダイレクト再生 (無変換・即時)');
    if (state.wp.roomId && state.wp.connected) window.ScApp.wpSend({ type: 'party_mode', playbackMode: 'direct' });
  } else {
    await startWinHlsPlayback(initialResumeAt, !isPartyGuestLoad, -1);
    if (state.wp.roomId && state.wp.connected) window.ScApp.wpSend({ type: 'party_mode', playbackMode: 'video' });
  }

  clearInterval(state.watchHeartbeatTimer);
  let tick = 0;
  let winStallLastPos = -1;
  let winStallTicks = 0;
  let winStartupBlackTicks = 0;
  let winStuckPausedTicks = 0;
  state.watchHeartbeatTimer = setInterval(() => {
    if (!state.watchVideoId || state.watchVideoId !== videoId) return;
    const cur = getWinPlaybackTime();
    if (state.view === 'watch' && window.ScPlayerPro) window.ScPlayerPro.onTick1s(cur);
    tick++;
    if (tick % 10 === 0 && !watchVid.paused && cur > 3 && state.user) {
      window.ScApp.api('POST', `/api/app/videos/${encodeURIComponent(videoId)}/heartbeat`, {
        position: cur,
        duration: watchVid.duration || 0,
        isPartyGuest: Boolean(state.wp.roomId && !state.wp.isHost)
      });
    }
    if (state.view !== 'watch' || watchVid.ended) {
      winStallTicks = 0;
      winStartupBlackTicks = 0;
      winStuckPausedTicks = 0;
      return;
    }
    const partyPausedGuest = Boolean(state.wp.roomId && !state.wp.isHost && state.wp.lastAuthState && !state.wp.lastAuthState.playing);
    const expectActiveVideo = Boolean(state.watchWantPlay && !partyPausedGuest && !isWpAudioModeActive());

    // 1. 再生開始前の真っ暗画面・読み込み固着検知 (paused のまま readyState < 2 または videoWidth === 0 でも確実に回復)
    if (expectActiveVideo && (watchVid.readyState < 2 || watchVid.videoWidth === 0)) {
      winStartupBlackTicks++;
      if (winStartupBlackTicks === 4) {
        showToast('映像を読み込んでいます...');
        if (watchVid.readyState >= 2 && watchVid.paused) {
          watchVid.play().catch(() => {});
        }
      } else if (winStartupBlackTicks >= 7) {
        winStartupBlackTicks = 0;
        triggerWinPlaybackSelfHeal(videoId, 'startup_black_screen');
        return;
      }
    } else {
      winStartupBlackTicks = 0;
    }

    // 2. 読み込み済みなのに意図せず一時停止のまま止まっている場合を自動再開
    if (expectActiveVideo && watchVid.readyState >= 2 && watchVid.videoWidth > 0 && watchVid.paused) {
      winStuckPausedTicks++;
      if (winStuckPausedTicks >= 3) {
        winStuckPausedTicks = 0;
        watchVid.play().catch(() => {});
      }
    } else {
      winStuckPausedTicks = 0;
    }

    // 3. 再生中のフリーズ・真っ暗フレーム自動検知＆自己復帰ウォッチドッグ
    if (!watchVid.paused) {
      const blackFrame = watchVid.readyState >= 2 && watchVid.videoWidth === 0;
      const stalled = (winStallLastPos >= 0 && Math.abs(cur - winStallLastPos) < 0.04);
      if (stalled || blackFrame) {
        winStallTicks++;
        if (winStallTicks === 3 && !blackFrame) {
          try { watchVid.currentTime = (watchVid.currentTime || 0) + 0.14; watchVid.play().catch(() => {}); } catch {}
        } else if (winStallTicks >= 6) {
          winStallTicks = 0;
          triggerWinPlaybackSelfHeal(videoId, blackFrame ? 'black_screen' : 'stall');
        }
      } else {
        winStallTicks = 0;
        winSelfHealState.count = 0;
      }
      winStallLastPos = cur;
    } else {
      winStallTicks = 0;
      winStallLastPos = cur;
    }
  }, 1000);

  loadWatchComments(videoId);
  loadWatchRelated(videoId);
}

const winSelfHealState = { videoId: '', count: 0, lastAt: 0, timer: null };

function triggerWinPlaybackSelfHeal(targetVid, reason = 'error') {
  if (!targetVid || state.watchVideoId !== targetVid || state.view !== 'watch') return;
  const nowMs = Date.now();
  if ((nowMs - winSelfHealState.lastAt) < 2200) return;
  winSelfHealState.lastAt = nowMs;
  if (winSelfHealState.videoId !== targetVid) {
    winSelfHealState.videoId = targetVid;
    winSelfHealState.count = 0;
  }
  winSelfHealState.count++;
  if (winSelfHealState.count > 6) {
    showToast('再生の再接続に失敗しました。もう一度開き直してください');
    return;
  }
  const resumeAt = Math.max(0, getWinPlaybackTime());
  const curTitle = (state.watchMeta && state.watchMeta.title) || '';
  const delayMs = Math.min(5000, 600 * winSelfHealState.count);
  showToast(`再生を再接続しています (${winSelfHealState.count}/6)...`);
  if (winSelfHealState.timer) clearTimeout(winSelfHealState.timer);
  winSelfHealState.timer = setTimeout(() => {
    if (state.watchVideoId !== targetVid || state.view !== 'watch') return;
    // 2回目以降は HLS ⇔ Direct を反転して粘り強く復帰（RT変換遅延やデコーダ詰まり時も真っ暗のまま放置しない）
    if (winSelfHealState.count >= 2 && (state.winUserPlaybackMode === 'auto' || winSelfHealState.count >= 3)) {
      const prevMode = state.winUserPlaybackMode;
      state.winUserPlaybackMode = state.watchIsDirectPlay ? 'hls' : 'direct';
      openVideo(targetVid, curTitle, { startSec: resumeAt, fromParty: Boolean(state.wp.roomId), bypassPartyGuard: true })
        .finally(() => { state.winUserPlaybackMode = prevMode; });
      return;
    }
    openVideo(targetVid, curTitle, { startSec: resumeAt, fromParty: Boolean(state.wp.roomId), bypassPartyGuard: true });
  }, delayMs);
}

window.addEventListener('online', () => {
  if (winSelfHealState.count > 0 && state.watchVideoId && state.view === 'watch') {
    winSelfHealState.count = 0;
    triggerWinPlaybackSelfHeal(state.watchVideoId, 'online_reconnect');
  }
});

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
    duration: (paths.item && paths.item.durationSec) || 0,
    isOffline: true
  };
  const allOff = (await window.ScApp.offlineList()) || [];
  const otherOff = allOff.filter((x) => x.status === 'done' && x.videoId !== videoId);
  state.watchNextCandidate = otherOff.length
    ? { id: otherOff[0].videoId, title: otherOff[0].title || otherOff[0].videoId, thumbnailUrl: otherOff[0].thumbUrl || '', isOffline: true }
    : null;
  window.ScApp.audioStop();
  $('watch-title').textContent = state.watchMeta.title;
  $('watch-sub').textContent = `${state.watchMeta.uploaderName} · オフライン再生 (${(paths.item && paths.item.quality) || ''})`;
  updateDesktopMediaSession(state.watchMeta);
  setWatchDescription((paths.item && paths.item.description) || '');
  $('watch-comments-list').innerHTML = `<div style="color:#64748b;font-size:12px;">オフライン再生中</div>`;
  $('watch-related-list').innerHTML = otherOff.map((o) => `
    <div class="rel-item" data-off-id="${esc(o.videoId)}">
      <img class="rel-thumb" src="${esc(o.thumbUrl || '')}" alt="">
      <div class="rel-info">
        <div class="rel-title">${esc(o.title || o.videoId)}</div>
        <div class="rel-meta">${esc([o.uploaderName, fmtDur(o.durationSec), 'オフライン'].filter(Boolean).join(' · '))}</div>
      </div>
    </div>
  `).join('');
  $('watch-related-list').querySelectorAll('[data-off-id]').forEach((el) => {
    el.onclick = () => openOfflineVideo(el.dataset.offId);
  });

  watchVid.querySelectorAll('track').forEach((t) => t.remove());
  if (window.ScPlayerPro) await window.ScPlayerPro.onLoadedOfflineSubs(paths.subtitles || []);
  watchVid.onended = () => {
    if (window.ScPlayerPro) window.ScPlayerPro.onVideoEnded();
  };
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
  const items = (Array.isArray(raw) ? raw : (raw && (raw.items || raw.videos)) || []).filter((x) => x && x.id && x.id !== videoId);
  // シリーズ次話が無い単発動画でも、おすすめ先頭動画を自動再生候補として必ず設定する
  if ((!state.watchNextCandidate || !state.watchNextCandidate.id) && items.length > 0 && state.watchVideoId === videoId) {
    state.watchNextCandidate = {
      id: items[0].id,
      title: items[0].title || '次の動画',
      thumbnail: items[0].thumbnail || '',
      thumbnailUrl: items[0].thumbnailUrl || ''
    };
  }
  $('watch-related-list').innerHTML = items.map((x) => `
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

let winLiveHudInit = false;
let winLiveHudHideTimer = null;
let winLiveRetryTimer = null;
let winLiveMetaTimer = null;
let winLiveEdgeTimer = null;
let winLiveStreamUrl = '';
let winLiveStreamHeaders = {};

function showWinLiveHud(keepVisible = false) {
  const stage = $('live-stage');
  if (!stage) return;
  stage.classList.remove('hud-hidden');
  clearTimeout(winLiveHudHideTimer);
  const lv = $('live-video');
  if (!keepVisible && lv && !lv.paused) {
    winLiveHudHideTimer = setTimeout(() => {
      if (lv && !lv.paused) stage.classList.add('hud-hidden');
    }, 3000);
  }
}

function setWinLiveWait(visible, msg = '', showRetryBtn = true) {
  const ov = $('live-wait-overlay');
  if (!ov) return;
  ov.style.display = visible ? 'flex' : 'none';
  if (msg && $('live-wait-msg')) $('live-wait-msg').textContent = msg;
  if ($('btn-live-retry')) $('btn-live-retry').style.display = showRetryBtn ? '' : 'none';
}

function updateWinLiveHudButtons() {
  const lv = $('live-video');
  if (!lv) return;
  if ($('live-btn-play')) {
    $('live-btn-play').innerHTML = lv.paused
      ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><polygon points="6,4 20,12 6,20"/></svg>'
      : '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
  }
  if ($('live-btn-mute')) {
    const isMuted = lv.muted || lv.volume === 0;
    $('live-btn-mute').innerHTML = isMuted
      ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>'
      : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
  }
  if ($('live-vol-slider')) $('live-vol-slider').value = lv.muted ? 0 : lv.volume;
  const edgeBtn = $('live-btn-edge');
  if (edgeBtn && lv.buffered && lv.buffered.length > 0) {
    const liveEdge = lv.buffered.end(lv.buffered.length - 1);
    const lag = Math.max(0, liveEdge - lv.currentTime);
    if (lag > 8) {
      edgeBtn.classList.add('behind');
      edgeBtn.innerHTML = `<span class="live-dot-pulse"></span> -${Math.round(lag)}s (最新へ)`;
    } else {
      edgeBtn.classList.remove('behind');
      edgeBtn.innerHTML = `<span class="live-dot-pulse"></span> LIVE`;
    }
    if ($('live-hud-status') && !lv.paused && lv.readyState >= 3) {
      $('live-hud-status').textContent = lag > 1 ? `遅延 ${lag.toFixed(1)}s` : 'リアルタイム再生中';
    }
  }
}

function initWinLivePlayerHud() {
  if (winLiveHudInit) return;
  winLiveHudInit = true;
  const stage = $('live-stage');
  const lv = $('live-video');
  if (!stage || !lv) return;

  const togglePlay = () => {
    if (lv.paused) {
      if (lv.buffered && lv.buffered.length > 0) {
        const end = lv.buffered.end(lv.buffered.length - 1);
        if (end - lv.currentTime > 6) lv.currentTime = Math.max(0, end - 1.5);
      }
      lv.play().catch(() => {});
    } else {
      lv.pause();
    }
    showWinLiveHud();
  };

  stage.addEventListener('mousemove', () => showWinLiveHud());
  stage.addEventListener('mouseleave', () => { if (!lv.paused) stage.classList.add('hud-hidden'); });
  lv.addEventListener('click', togglePlay);
  lv.addEventListener('dblclick', () => {
    if (document.fullscreenElement === stage) document.exitFullscreen().catch(() => {});
    else stage.requestFullscreen().catch(() => {});
  });
  lv.addEventListener('play', () => { updateWinLiveHudButtons(); showWinLiveHud(); });
  lv.addEventListener('pause', () => { updateWinLiveHudButtons(); showWinLiveHud(true); });
  lv.addEventListener('playing', () => {
    setWinLiveWait(false);
    if ($('live-hud-status')) $('live-hud-status').textContent = 'リアルタイム再生中';
    updateWinLiveHudButtons();
  });
  lv.addEventListener('waiting', () => {
    if (state.liveId) {
      if ($('live-hud-status')) $('live-hud-status').textContent = 'バッファリング中...';
    }
  });
  lv.addEventListener('volumechange', updateWinLiveHudButtons);

  if ($('live-btn-play')) $('live-btn-play').onclick = togglePlay;
  if ($('live-btn-edge')) $('live-btn-edge').onclick = () => {
    if (lv.buffered && lv.buffered.length > 0) {
      const end = lv.buffered.end(lv.buffered.length - 1);
      lv.currentTime = Math.max(0, end - 1.2);
    }
    if (lv.paused) lv.play().catch(() => {});
    updateWinLiveHudButtons();
  };
  if ($('live-btn-mute')) $('live-btn-mute').onclick = () => { lv.muted = !lv.muted; updateWinLiveHudButtons(); };
  if ($('live-vol-slider')) $('live-vol-slider').oninput = (e) => {
    const v = parseFloat(e.target.value);
    lv.volume = Number.isFinite(v) ? v : 1;
    lv.muted = lv.volume === 0;
    updateWinLiveHudButtons();
  };
  if ($('live-btn-reload')) $('live-btn-reload').onclick = () => {
    if (state.liveId) attachWinLiveHls(true);
  };
  if ($('btn-live-retry')) $('btn-live-retry').onclick = () => {
    if (state.liveId) attachWinLiveHls(true);
  };
  if ($('live-btn-fs')) $('live-btn-fs').onclick = () => {
    if (document.fullscreenElement === stage) document.exitFullscreen().catch(() => {});
    else stage.requestFullscreen().catch(() => {});
  };
}

async function attachWinLiveHls(isManual = false) {
  if (!state.liveId || !winLiveStreamUrl) return;
  clearTimeout(winLiveRetryTimer);
  const lv = $('live-video');
  if (!lv) return;

  if (state.liveHls) {
    try { state.liveHls.destroy(); } catch {}
    state.liveHls = null;
  }

  const proxied = await window.ScApp.prepareStreamProxy(winLiveStreamHeaders, winLiveStreamUrl);
  if (!state.liveId) return;

  setWinLiveWait(true, isManual ? 'ライブストリームへ再接続しています...' : 'ライブ映像の受信を待機しています...', true);
  if ($('live-hud-status')) $('live-hud-status').textContent = '接続中...';

  if (window.Hls && Hls.isSupported()) {
    const hls = new Hls({
      enableWorker: true,
      lowLatencyMode: true,
      liveSyncDurationCount: 2,
      liveMaxLatencyDurationCount: 6,
      maxBufferLength: 10,
      maxMaxBufferLength: 20,
      manifestLoadingMaxRetry: 4,
      manifestLoadingRetryDelay: 1200,
      levelLoadingMaxRetry: 4,
      fragLoadingMaxRetry: 4
    });
    state.liveHls = hls;
    hls.loadSource(proxied);
    hls.attachMedia(lv);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      setWinLiveWait(false);
      lv.play().catch(() => { showWinLiveHud(true); });
    });
    hls.on(Hls.Events.FRAG_LOADED, () => {
      setWinLiveWait(false);
    });
    hls.on(Hls.Events.ERROR, (_ev, data) => {
      if (!state.liveId || state.liveHls !== hls) return;
      if (data && data.fatal) {
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError();
          return;
        }
        try { hls.destroy(); } catch {}
        if (state.liveHls === hls) state.liveHls = null;
        const code = data.response && data.response.code;
        const msg = code === 404
          ? '配信映像を生成中です。自動で再接続しています...'
          : (code === 403 ? 'このライブ配信へのアクセス権限がありません' : '配信ストリームへの接続が途切れました。自動再接続中...');
        setWinLiveWait(true, msg, true);
        if ($('live-hud-status')) $('live-hud-status').textContent = '再接続待機中...';
        if (code !== 403) {
          winLiveRetryTimer = setTimeout(() => {
            if (state.liveId) attachWinLiveHls(false);
          }, 2500);
        }
      }
    });
  } else {
    lv.src = proxied;
    lv.play().catch(() => {});
  }
}

async function refreshWinLiveMeta() {
  if (!state.liveId) return;
  const r = await window.ScApp.api('GET', `/api/live/${encodeURIComponent(state.liveId)}`);
  if (!r || !r.ok || !r.data || !state.liveId) return;
  const d = r.data;
  const viewers = Number(d.viewer_count ?? d.viewerCount ?? 0);
  const uploader = d.uploader_name || d.uploaderName || d.uploader_username || '';
  if ($('live-watch-title')) $('live-watch-title').textContent = d.title || 'ライブ配信';
  if ($('live-hud-title')) $('live-hud-title').textContent = d.title || 'ライブ配信';
  if ($('live-hud-viewers')) $('live-hud-viewers').textContent = `${viewers}人視聴中`;
  if ($('live-watch-meta')) {
    $('live-watch-meta').textContent = d.is_live
      ? [uploader, `LIVE · ${viewers}人視聴中`].filter(Boolean).join(' · ')
      : [uploader, '配信終了 / オフライン'].filter(Boolean).join(' · ');
  }
  if (!d.is_live && !state.liveHls) {
    setWinLiveWait(true, 'このライブ配信は現在オフラインです', true);
  }
}

async function openLiveWatch(liveId, title) {
  initWinLivePlayerHud();
  showView('live');
  document.querySelectorAll('#view-live .sub-tab').forEach((b) => b.classList.toggle('active', b.dataset.livetab === 'browse'));
  if ($('live-tab-browse')) $('live-tab-browse').style.display = 'block';
  if ($('live-tab-studio')) $('live-tab-studio').style.display = 'none';
  if ($('live-tab-broadcast')) $('live-tab-broadcast').style.display = 'none';

  clearTimeout(winLiveRetryTimer);
  clearInterval(winLiveMetaTimer);
  clearInterval(winLiveEdgeTimer);

  state.liveId = liveId;
  $('live-player-wrap').style.display = 'block';
  $('live-watch-title').textContent = title || 'ライブ配信';
  if ($('live-hud-title')) $('live-hud-title').textContent = title || 'ライブ配信';
  $('live-watch-meta').textContent = '接続中...';
  setWinLiveWait(true, 'ライブ情報を取得しています...', false);
  showWinLiveHud(true);

  const r = await window.ScApp.api('GET', `/api/live/${encodeURIComponent(liveId)}`);
  if (!state.liveId || state.liveId !== liveId) return;
  if (!r || !r.ok || !r.data) {
    setWinLiveWait(true, (r && r.data && r.data.error) || 'ライブ配信情報の取得に失敗しました', true);
    return;
  }
  const d = r.data;
  if (d.locked) {
    setWinLiveWait(true, 'このライブ配信はパスワード保護されています（Webから視聴するかパスワード認証を行ってください）', false);
    return;
  }
  const uploader = d.uploader_name || d.uploaderName || d.uploader_username || '';
  const viewers = Number(d.viewer_count ?? d.viewerCount ?? 0);
  $('live-watch-title').textContent = d.title || title || 'ライブ配信';
  if ($('live-hud-title')) $('live-hud-title').textContent = d.title || title || 'ライブ配信';
  if ($('live-hud-viewers')) $('live-hud-viewers').textContent = `${viewers}人視聴中`;
  $('live-watch-meta').textContent = [uploader, `LIVE · ${viewers}人視聴中`].filter(Boolean).join(' · ');

  const rawHls = d.hlsPlayUrl || d.hlsUrl || d.hls_url || `${state.config.serverUrl}/video/stream/live/${encodeURIComponent(liveId)}/index.m3u8`;
  winLiveStreamUrl = /^https?:\/\//i.test(rawHls)
    ? rawHls
    : `${state.config.serverUrl}${rawHls.startsWith('/') ? '' : '/'}${rawHls}`;
  winLiveStreamHeaders = {};
  if (d.stream_sid && d.stream_nonce) {
    winLiveStreamHeaders['Cookie'] = `sc_stream_sid=${d.stream_sid}; sc_stream_nonce=${d.stream_nonce}`;
  }

  await attachWinLiveHls(false);
  loadLiveChat();
  clearInterval(state.liveChatTimer);
  state.liveChatTimer = setInterval(loadLiveChat, 3000);
  winLiveMetaTimer = setInterval(refreshWinLiveMeta, 8000);
  winLiveEdgeTimer = setInterval(updateWinLiveHudButtons, 1000);
}

function stopLivePlayer() {
  clearInterval(state.liveChatTimer);
  clearTimeout(winLiveRetryTimer);
  clearInterval(winLiveMetaTimer);
  clearInterval(winLiveEdgeTimer);
  clearTimeout(winLiveHudHideTimer);
  const lv = $('live-video');
  if (lv) { lv.pause(); lv.removeAttribute('src'); lv.load(); }
  if (state.liveHls) { try { state.liveHls.destroy(); } catch {} state.liveHls = null; }
  winLiveStreamUrl = '';
  winLiveStreamHeaders = {};
  $('live-player-wrap').style.display = 'none';
  state.liveId = '';
}

async function loadLiveChat() {
  if (!state.liveId) return;
  const r = await window.ScApp.api('GET', `/api/live/${encodeURIComponent(state.liveId)}/chat`);
  const list = Array.isArray(r && r.data) ? r.data : [];
  $('live-chat-msgs').innerHTML = list.map((m) =>
    `<div style="font-size:12.5px;"><strong style="color:var(--accent);">${esc(m.display_name || m.username || '視聴者')}</strong>: ${esc(m.message || m.content)}</div>`
  ).join('');
  $('live-chat-msgs').scrollTop = $('live-chat-msgs').scrollHeight;
}

async function loadObsConfig() {
  const r = await window.ScApp.api('GET', '/api/live/my-stream');
  if (!r.ok || !r.data) { showToast('ログインが必要です'); return; }
  const host = new URL(state.config.serverUrl).hostname;
  $('obs-rtmp-url').value = r.data.rtmpUrl || r.data.rtmp_url || `rtmp://${host}:1935/live`;
  $('obs-stream-key').value = r.data.streamKey || r.data.stream_key || '';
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

let offlineFilterMode = 'all';

function renderOfflineView() {
  const allItems = state.offlineItems || [];
  const totalBytes = allItems.reduce((a, b) => a + (Number(b.sizeBytes) || 0), 0);
  const mb = totalBytes / (1024 * 1024);
  const audioCount = allItems.filter(x => x.mediaType === 'audio').length;
  $('offline-summary').textContent = `${allItems.length}件 (音楽のみ ${audioCount}件) · ${mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`}`;
  const items = allItems.filter((it) => {
    if (offlineFilterMode === 'audio') return it.mediaType === 'audio';
    if (offlineFilterMode === 'video') return it.mediaType !== 'audio';
    return true;
  });
  if (!items.length) {
    $('offline-grid').innerHTML = `<div style="color:#8a9bb5;padding:24px 0;">該当するダウンロード項目はありません。動画再生画面の「ダウンロード」から動画または音楽のみを保存できます。</div>`;
    return;
  }
  $('offline-grid').innerHTML = items.map((it) => {
    const itemMb = (Number(it.sizeBytes) || 0) / (1024 * 1024);
    const sz = itemMb >= 1024 ? `${(itemMb / 1024).toFixed(2)} GB` : `${itemMb.toFixed(1)} MB`;
    const isAudioOnly = it.mediaType === 'audio';
    const badge = isAudioOnly ? (it.audioLabel || it.quality || '音楽') : (it.quality || '動画');
    const st = it.status === 'downloading' ? `保存中 ${it.progress || 0}%`
      : (it.status === 'error' ? `エラー: ${it.error || ''}` : `${badge} · ${sz}`);
    const ready = it.status === 'done';
    return `
      <div class="panel-card" style="margin:0;padding:12px;display:flex;flex-direction:column;gap:8px;">
        <div style="display:flex;align-items:center;gap:6px;">
          <span style="font-size:10px;font-weight:700;padding:2px 7px;border-radius:999px;background:${isAudioOnly ? 'rgba(56,189,248,0.18)' : 'rgba(148,163,184,0.16)'};color:${isAudioOnly ? '#38bdf8' : '#cbd5e1'};">${isAudioOnly ? '音楽のみ' : '動画'}</span>
        </div>
        <div style="font-size:13.5px;font-weight:700;color:#fff;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">${esc(it.title)}</div>
        <div style="font-size:11.5px;color:var(--dim);">${esc(it.uploaderName || 'StreamCast')} · ${esc(st)}</div>
        ${it.status === 'downloading' ? `<div style="height:4px;background:#1e2d48;border-radius:99px;overflow:hidden;"><div style="width:${it.progress || 0}%;height:100%;background:var(--accent);"></div></div>` : ''}
        <div style="display:flex;gap:6px;margin-top:auto;">
          ${isAudioOnly
            ? `<button class="btn-primary off-play-music" data-id="${esc(it.videoId)}" data-title="${esc(it.title)}" data-artist="${esc(it.uploaderName || '')}" style="height:32px;padding:0 12px;font-size:12px;" ${ready ? '' : 'disabled'}>音楽再生</button>`
            : `<button class="btn-primary off-play-vid" data-id="${esc(it.videoId)}" style="height:32px;padding:0 12px;font-size:12px;" ${ready ? '' : 'disabled'}>動画再生</button>
               <button class="btn-ghost off-play-music" data-id="${esc(it.videoId)}" data-title="${esc(it.title)}" data-artist="${esc(it.uploaderName || '')}" style="height:32px;padding:0 10px;font-size:12px;" ${ready ? '' : 'disabled'}>音楽再生</button>`}
          <button class="btn-ghost off-del" data-id="${esc(it.videoId)}" style="height:32px;padding:0 10px;font-size:12px;color:#f87171;">削除</button>
        </div>
      </div>`;
  }).join('');
  $('offline-grid').querySelectorAll('.off-play-vid').forEach((b) => { b.onclick = () => openOfflineVideo(b.dataset.id); });
  $('offline-grid').querySelectorAll('.off-play-music').forEach((b) => {
    b.onclick = () => playTrackInMusicPlayer({ videoId: b.dataset.id, title: b.dataset.title, artist: b.dataset.artist }, true);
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

let winSearchRawItems = [];
let winSearchSort = 'relevance';
let winSearchDur = 'all';

function renderFilteredWinSearch() {
  const grid = $('search-grid');
  if (!grid) return;
  let list = winSearchRawItems.slice();
  if (winSearchDur === 'short') list = list.filter((v) => Number(v.duration || 0) > 0 && Number(v.duration || 0) < 240);
  else if (winSearchDur === 'medium') list = list.filter((v) => Number(v.duration || 0) >= 240 && Number(v.duration || 0) <= 1200);
  else if (winSearchDur === 'long') list = list.filter((v) => Number(v.duration || 0) > 1200);
  if (winSearchSort === 'newest') list.sort((a, b) => new Date(b.created_at || b.createdAt || 0) - new Date(a.created_at || a.createdAt || 0));
  else if (winSearchSort === 'views') list.sort((a, b) => Number(b.views || 0) - Number(a.views || 0));
  if ($('search-count-badge')) $('search-count-badge').textContent = `${list.length}件`;
  grid.innerHTML = list.length ? list.map(cardHtml).join('') : `<div style="color:#94a3b8;grid-column:1/-1;">条件に一致する動画がありませんでした</div>`;
  bindCards(grid);
}

document.querySelectorAll('#search-filter-bar [data-ssort]').forEach((b) => {
  b.onclick = () => {
    winSearchSort = b.dataset.ssort || 'relevance';
    document.querySelectorAll('#search-filter-bar [data-ssort]').forEach((x) => x.classList.toggle('active', x === b));
    if (state.searchMode === 'video') renderFilteredWinSearch();
  };
});
document.querySelectorAll('#search-filter-bar [data-sdur]').forEach((b) => {
  b.onclick = () => {
    winSearchDur = b.dataset.sdur || 'all';
    document.querySelectorAll('#search-filter-bar [data-sdur]').forEach((x) => x.classList.toggle('active', x === b));
    if (state.searchMode === 'video') renderFilteredWinSearch();
  };
});

async function runSearch(query) {
  const q = String(query || '').trim();
  if (!q) return;
  state.lastSearchQuery = q;
  showView('search');
  if ($('search-filter-bar')) $('search-filter-bar').style.display = state.searchMode === 'video' ? 'flex' : 'none';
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
  winSearchRawItems = items;
  renderFilteredWinSearch();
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
  if ($('hud-back10')) $('hud-back10').textContent = `-${c.seekSeconds || 10}s`;
  if ($('hud-fwd10')) $('hud-fwd10').textContent = `+${c.seekSeconds || 10}s`;
  $('set-offline-q').value = c.offlineQuality || '720p';
  $('set-auto-next').checked = c.autoPlayNext !== false;
  $('set-auto-skip').checked = Boolean(c.autoSkipIntro);
  $('set-def-sub').checked = c.defaultSubtitles !== false;
  $('set-start-tv').checked = Boolean(c.startInTvMode);
  $('set-tray').checked = c.minimizeToTray !== false;
  if ($('set-notify-sound')) $('set-notify-sound').checked = c.notifySound !== false;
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
    if ($('live-tab-studio')) $('live-tab-studio').style.display = t === 'studio' ? 'block' : 'none';
    $('live-tab-broadcast').style.display = t === 'broadcast' ? 'block' : 'none';
    if (t === 'broadcast') loadObsConfig();
    if (t === 'studio') initWinAppLiveStudio();
  };
});

// ─── Windows アプリ直接ライブ配信 (カメラ / 画面録画 -> WSS -> RTMP) ──
const appLive = {
  mode: 'camera', // 'camera' | 'screen'
  active: false,
  selectedScreenId: '',
  previewStream: null,
  captureStreams: [],
  recorder: null,
  audioCtx: null,
  timerId: null,
  startedAt: 0,
  watchUrl: '',
  initialized: false
};

function fmtLiveClock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function stopAppLivePreviewStreams() {
  for (const st of appLive.captureStreams) {
    try { st.getTracks().forEach((t) => t.stop()); } catch {}
  }
  appLive.captureStreams = [];
  if (appLive.previewStream) {
    try { appLive.previewStream.getTracks().forEach((t) => t.stop()); } catch {}
    appLive.previewStream = null;
  }
  if (appLive.audioCtx) {
    try { appLive.audioCtx.close(); } catch {}
    appLive.audioCtx = null;
  }
  const v = $('app-live-preview');
  if (v) v.srcObject = null;
}

async function refreshWinLiveDevices() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const cams = devs.filter((d) => d.kind === 'videoinput');
    const mics = devs.filter((d) => d.kind === 'audioinput');
    const camSel = $('app-live-cam-select');
    const micSel = $('app-live-mic-select');
    if (camSel) {
      const prev = camSel.value;
      camSel.innerHTML = cams.length
        ? cams.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `カメラ ${i + 1}`)}</option>`).join('')
        : '<option value="">カメラ未検出</option>';
      if (prev && cams.some((c) => c.deviceId === prev)) camSel.value = prev;
    }
    if (micSel) {
      const prev = micSel.value;
      micSel.innerHTML = '<option value="__none__">マイク OFF</option>' + mics.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `マイク ${i + 1}`)}</option>`).join('');
      if (prev) micSel.value = prev;
      else if (mics.length) micSel.value = mics[0].deviceId;
    }
  } catch {}
}

async function refreshWinDesktopSources() {
  const grid = $('app-live-screen-grid');
  if (!grid) return;
  grid.innerHTML = '<div style="color:#94a3b8;font-size:12px;">画面ソースを取得中...</div>';
  const r = await window.ScApp.getDesktopSources();
  const list = (r && r.ok && Array.isArray(r.sources)) ? r.sources : [];
  if (!list.length) {
    grid.innerHTML = `<div style="color:#f87171;font-size:12px;">${esc((r && r.error) || '画面ソースを取得できませんでした')}</div>`;
    return;
  }
  if (!appLive.selectedScreenId || !list.some((s) => s.id === appLive.selectedScreenId)) {
    appLive.selectedScreenId = list[0].id;
  }
  grid.innerHTML = list.map((s) => `
    <button type="button" class="screen-src-card ${s.id === appLive.selectedScreenId ? 'active' : ''}" data-src-id="${esc(s.id)}">
      <img src="${esc(s.thumbnailDataUrl || '')}" alt="">
      <span>${esc(s.name)}</span>
    </button>
  `).join('');
  grid.querySelectorAll('.screen-src-card').forEach((btn) => {
    btn.onclick = () => {
      if (appLive.active) { showToast('配信中はソースを切り替えられません'); return; }
      appLive.selectedScreenId = btn.dataset.srcId || '';
      grid.querySelectorAll('.screen-src-card').forEach((x) => x.classList.toggle('active', x.dataset.srcId === appLive.selectedScreenId));
      startWinLivePreview();
    };
  });
}

function getWinLiveRes() {
  const q = Number($('app-live-quality')?.value || 720);
  if (q === 1080) return { width: 1920, height: 1080, bitrate: 4200 };
  if (q === 480) return { width: 854, height: 480, bitrate: 1200 };
  return { width: 1280, height: 720, bitrate: 2500 };
}

async function startWinLivePreview() {
  stopAppLivePreviewStreams();
  const res = getWinLiveRes();
  const statusEl = $('app-live-status-msg');
  try {
    if (appLive.mode === 'camera') {
      const camId = $('app-live-cam-select')?.value || '';
      const micId = $('app-live-mic-select')?.value || '';
      const vCons = { width: { ideal: res.width }, height: { ideal: res.height }, frameRate: { ideal: 30 } };
      if (camId) vCons.deviceId = { exact: camId };
      const aCons = (micId && micId !== '__none__') ? { deviceId: { exact: micId }, echoCancellation: true, noiseSuppression: true } : false;
      const st = await navigator.mediaDevices.getUserMedia({ video: vCons, audio: aCons });
      appLive.captureStreams.push(st);
      appLive.previewStream = st;
      await refreshWinLiveDevices();
    } else {
      if (!appLive.selectedScreenId) await refreshWinDesktopSources();
      if (!appLive.selectedScreenId) throw new Error('配信する画面を選択してください');
      const wantSys = Boolean($('app-live-sys-audio')?.checked);
      const wantMic = Boolean($('app-live-mic-on')?.checked);
      const scrCons = {
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: appLive.selectedScreenId,
            maxWidth: res.width,
            maxHeight: res.height,
            maxFrameRate: 30
          }
        },
        audio: wantSys ? { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: appLive.selectedScreenId } } : false
      };
      let scrStream;
      try {
        scrStream = await navigator.mediaDevices.getUserMedia(scrCons);
      } catch {
        // システム音声取得非対応ソースの場合は映像のみでフォールバック
        scrStream = await navigator.mediaDevices.getUserMedia({ video: scrCons.video, audio: false });
      }
      appLive.captureStreams.push(scrStream);

      let micStream = null;
      if (wantMic) {
        try {
          const micId = $('app-live-mic-select')?.value || '';
          micStream = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: (micId && micId !== '__none__') ? { deviceId: { exact: micId }, echoCancellation: true } : true
          });
          appLive.captureStreams.push(micStream);
        } catch {}
      }

      const audioTracks = [
        ...(scrStream.getAudioTracks() || []),
        ...(micStream ? micStream.getAudioTracks() : [])
      ];
      let finalAudioTracks = [];
      if (audioTracks.length >= 2) {
        const ctx = new AudioContext();
        appLive.audioCtx = ctx;
        const dest = ctx.createMediaStreamDestination();
        audioTracks.forEach((tr) => {
          const src = ctx.createMediaStreamSource(new MediaStream([tr]));
          src.connect(dest);
        });
        finalAudioTracks = dest.stream.getAudioTracks();
      } else {
        finalAudioTracks = audioTracks;
      }
      appLive.previewStream = new MediaStream([...scrStream.getVideoTracks(), ...finalAudioTracks]);
    }
    const v = $('app-live-preview');
    if (v) { v.srcObject = appLive.previewStream; v.play().catch(() => {}); }
    if (statusEl && !appLive.active) statusEl.textContent = 'プレビュー準備完了。「ライブ配信を開始」を押すと配信が始まります。';
    return true;
  } catch (e) {
    if (statusEl) statusEl.textContent = 'キャプチャ取得エラー: ' + ((e && e.message) || e);
    return false;
  }
}

async function startWinAppBroadcast() {
  if (!state.user) { showToast('ライブ配信にはログインが必要です'); openLoginModal(); return; }
  const role = String(state.user.role || '').toLowerCase();
  if (role !== 'admin' && role !== 'uploader') {
    showToast('ライブ配信には投稿者以上の権限が必要です');
    return;
  }
  const btn = $('btn-app-live-toggle');
  const statusEl = $('app-live-status-msg');
  if (!appLive.previewStream) {
    const okPrev = await startWinLivePreview();
    if (!okPrev) return;
  }
  if (btn) { btn.disabled = true; btn.textContent = '接続中...'; }
  const res = getWinLiveRes();
  const title = ($('app-live-title')?.value || '').trim() || `${state.user.display_name || state.user.username} のライブ配信`;
  const description = ($('app-live-desc')?.value || '').trim();
  const visibility = $('app-live-vis')?.value || 'public';
  const saveArchive = Boolean($('app-live-archive')?.checked);

  const prep = await window.ScApp.api('POST', '/api/live/app-broadcast/prepare', { title, description, visibility, saveArchive });
  if (!prep || !prep.ok) {
    if (btn) { btn.disabled = false; btn.textContent = '● ライブ配信を開始'; }
    showToast((prep && prep.data && prep.data.error) || '配信準備に失敗しました');
    return;
  }
  appLive.watchUrl = (prep.data && prep.data.watchUrl) || '';

  const hasAudio = appLive.previewStream.getAudioTracks().length > 0;
  const conn = await window.ScApp.liveIngestStart({
    format: 'webm',
    hasAudio,
    bitrate: res.bitrate,
    title,
    description,
    visibility,
    saveArchive
  });
  if (!conn || !conn.ok) {
    if (btn) { btn.disabled = false; btn.textContent = '● ライブ配信を開始'; }
    showToast((conn && conn.error) || '配信サーバーに接続できませんでした');
    return;
  }

  const mimeCandidates = hasAudio
    ? ['video/webm;codecs=vp8,opus', 'video/webm;codecs=h264,opus', 'video/webm']
    : ['video/webm;codecs=vp8', 'video/webm;codecs=h264', 'video/webm'];
  const chosenMime = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || 'video/webm';
  const recOpts = {
    mimeType: chosenMime,
    videoBitsPerSecond: res.bitrate * 1000
  };
  if (hasAudio) recOpts.audioBitsPerSecond = 128000;
  const rec = new MediaRecorder(appLive.previewStream, recOpts);
  rec.ondataavailable = async (ev) => {
    if (!appLive.active || !ev.data || ev.data.size === 0) return;
    try {
      const ab = await ev.data.arrayBuffer();
      window.ScApp.liveIngestChunk(new Uint8Array(ab));
    } catch {}
  };
  rec.onerror = () => stopWinAppBroadcast('録画エラーにより配信を停止しました');
  appLive.recorder = rec;
  appLive.active = true;
  appLive.startedAt = Date.now();
  rec.start(400);

  if (btn) { btn.disabled = false; btn.textContent = '■ ライブ配信を終了'; btn.style.background = '#334155'; }
  if ($('app-live-onair-pill')) { $('app-live-onair-pill').textContent = 'LIVE 配信中'; $('app-live-onair-pill').classList.add('on'); }
  if ($('btn-app-live-copy-url') && appLive.watchUrl) $('btn-app-live-copy-url').style.display = '';
  if (statusEl) statusEl.textContent = `ライブ配信中 (${appLive.mode === 'camera' ? 'カメラ' : '画面録画'} · ${res.height}p)。HLS が数秒で視聴可能になります。`;
  clearInterval(appLive.timerId);
  appLive.timerId = setInterval(() => {
    if ($('app-live-timer')) $('app-live-timer').textContent = fmtLiveClock((Date.now() - appLive.startedAt) / 1000);
  }, 1000);
}

function stopWinAppBroadcast(reasonMsg = '') {
  appLive.active = false;
  clearInterval(appLive.timerId);
  appLive.timerId = null;
  if (appLive.recorder) {
    try { if (appLive.recorder.state !== 'inactive') appLive.recorder.stop(); } catch {}
    appLive.recorder = null;
  }
  window.ScApp.liveIngestStop();
  const btn = $('btn-app-live-toggle');
  if (btn) { btn.disabled = false; btn.textContent = '● ライブ配信を開始'; btn.style.background = '#ef4444'; }
  if ($('app-live-onair-pill')) { $('app-live-onair-pill').textContent = '待機中'; $('app-live-onair-pill').classList.remove('on'); }
  if ($('app-live-timer')) $('app-live-timer').textContent = '00:00:00';
  if ($('app-live-stats')) $('app-live-stats').textContent = '';
  if (reasonMsg && $('app-live-status-msg')) $('app-live-status-msg').textContent = reasonMsg;
  else if ($('app-live-status-msg')) $('app-live-status-msg').textContent = 'ライブ配信を終了しました。';
}

async function initWinAppLiveStudio() {
  if (!appLive.initialized) {
    appLive.initialized = true;
    const setMode = async (m) => {
      if (appLive.active) { showToast('配信中はモード変更できません'); return; }
      appLive.mode = m;
      $('btn-app-live-mode-cam').className = m === 'camera' ? 'btn-primary' : 'btn-ghost';
      $('btn-app-live-mode-scr').className = m === 'screen' ? 'btn-primary' : 'btn-ghost';
      $('app-live-cam-controls').style.display = m === 'camera' ? 'grid' : 'none';
      $('app-live-scr-controls').style.display = m === 'screen' ? 'block' : 'none';
      if (m === 'screen') await refreshWinDesktopSources();
      await startWinLivePreview();
    };
    if ($('btn-app-live-mode-cam')) $('btn-app-live-mode-cam').onclick = () => setMode('camera');
    if ($('btn-app-live-mode-scr')) $('btn-app-live-mode-scr').onclick = () => setMode('screen');
    if ($('btn-app-live-refresh-src')) $('btn-app-live-refresh-src').onclick = () => refreshWinDesktopSources();
    if ($('app-live-cam-select')) $('app-live-cam-select').onchange = () => { if (!appLive.active) startWinLivePreview(); };
    if ($('app-live-mic-select')) $('app-live-mic-select').onchange = () => { if (!appLive.active) startWinLivePreview(); };
    if ($('app-live-quality')) $('app-live-quality').onchange = () => { if (!appLive.active) startWinLivePreview(); };
    if ($('btn-app-live-toggle')) $('btn-app-live-toggle').onclick = () => { if (appLive.active) stopWinAppBroadcast(); else startWinAppBroadcast(); };
    if ($('btn-app-live-copy-url')) $('btn-app-live-copy-url').onclick = () => {
      if (appLive.watchUrl) { window.ScApp.copyText(appLive.watchUrl); showToast('視聴URLをコピーしました'); }
    };
    window.ScApp.onLiveIngestEvent((ev) => {
      if (!ev) return;
      if (ev.type === 'ready' && ev.watchUrl) {
        appLive.watchUrl = ev.watchUrl;
        if ($('btn-app-live-copy-url')) $('btn-app-live-copy-url').style.display = '';
      } else if (ev.type === 'stats' && appLive.active) {
        const mb = ((Number(ev.bytesSent) || 0) / (1024 * 1024)).toFixed(1);
        if ($('app-live-stats')) $('app-live-stats').textContent = `送信済: ${mb} MB`;
      } else if (ev.type === 'error' && appLive.active) {
        stopWinAppBroadcast('配信エラー: ' + (ev.error || '不明なエラー'));
      }
    });
  }
  await refreshWinLiveDevices();
  if (!$('app-live-title').value && state.user) {
    $('app-live-title').value = `${state.user.display_name || state.user.username} のライブ配信`;
  }
  if (!appLive.active) startWinLivePreview();
}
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
  if (res && res.data && res.data.mustChangePassword) {
    $('login-err').textContent = 'パスワードの再設定が必要です。ブラウザからログインして新しいパスワードを設定してください。';
    if (window.ScApp && window.ScApp.openExternal) {
      window.ScApp.openExternal(`${state.config.serverUrl}/video/login.html`);
    }
    return;
  }
  if (res && res.data && res.data.requireTotp) {
    $('login-err').textContent = res.data.message || '二段階認証コード (6桁) を入力してください';
    $('login-totp').focus();
    return;
  }
  if (res && res.ok && res.data && res.data.authenticated !== false) {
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
function getCurrentWatchPositionSec() {
  const raw = Number(watchVid && watchVid.currentTime) || 0;
  const base = (typeof winCompatMode !== 'undefined' && winCompatMode) ? (Number(winCompatBaseSec) || 0) : 0;
  return Math.max(0, base + raw);
}

$('btn-bg-audio').onclick = async () => {
  const v = state.watchMeta; if (!v) return;
  const isWpGuest = Boolean(state.wp.roomId && !state.wp.isHost);
  const posSec = (isWpGuest && state.wp.lastAuthState && state.wp.lastAuthState.videoId === v.id)
    ? wpComputeTargetTime(state.wp.lastAuthState)
    : getCurrentWatchPositionSec();
  const shouldPlay = (isWpGuest && state.wp.lastAuthState && state.wp.lastAuthState.videoId === v.id)
    ? Boolean(state.wp.lastAuthState.playing)
    : !watchVid.paused;
  await playTrackInMusicPlayer({
    videoId: v.id,
    title: v.title,
    artist: v.uploaderName || 'StreamCast',
    thumbnailUrl: resolveImg(v.id, v.thumbnailUrl || v.thumbnail),
    positionSec: posSec
  }, true, { autoPlay: shouldPlay, fromPartyModeSwitch: Boolean(state.wp.roomId) });
};
if ($('btn-watch-sound')) {
  $('btn-watch-sound').onclick = () => openWindowsDspModal(state.watchVideoId || state.audioVideoId);
}
$('btn-offline-save').onclick = () => {
  const v = state.watchMeta; if (!v) return;
  openDownloadChoiceModal({
    videoId: v.id,
    title: v.title,
    uploaderName: v.uploaderName || '',
    thumbUrl: resolveImg(v.id, v.thumbnailUrl || v.thumbnail),
    durationSec: v.duration || 0
  });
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
    $('btn-like').textContent = `高評価 ${r.data.likes}`;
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
  let watchDescExpanded = false;
  function setWatchDescription(cleanDesc) {
    const wrap = $('watch-desc-wrap');
    const body = $('watch-desc');
    const toggle = $('btn-watch-desc-toggle');
    if (!body) return;
    watchDescExpanded = false;
    const trimmed = String(cleanDesc || '').replace(/^\s+|\s+$/g, '');
    if (!trimmed) {
      body.innerHTML = '';
      if (wrap) wrap.style.display = 'none';
      if (toggle) toggle.style.display = 'none';
      return;
    }
    body.innerHTML = linkifyDescriptionHtml(trimmed, 34);
    body.classList.add('clamped');
    if (wrap) wrap.style.display = 'block';
    const hasManyLines = trimmed.split('\n').length > 3 || trimmed.length > 120;
    if (toggle) {
      toggle.textContent = 'もっと見る';
      toggle.style.display = hasManyLines ? 'inline-block' : 'none';
    }
    requestAnimationFrame(() => {
      if (typeof layoutWatchToolbar === 'function') layoutWatchToolbar();
      if (!toggle || !body) return;
      const overflows = body.scrollHeight > body.clientHeight + 2;
      toggle.style.display = (overflows || hasManyLines) ? 'inline-block' : 'none';
    });
  }

  // アクションバーが 2 段に折り返さないよう幅超過ボタンを自動で「…」メニューへ集約
  const watchToolbarOrder = [
    'btn-watch-sound',
    'btn-watch-party',
    'btn-bg-audio',
    'btn-offline-save',
    'btn-watchlist',
    'btn-like',
    'btn-share-url'
  ];
  function layoutWatchToolbar() {
    const wrap = $('watch-toolbar-wrap');
    const bar = $('watch-toolbar');
    const anchor = $('watch-more-anchor');
    const menu = $('watch-more-menu');
    if (!wrap || !bar || !anchor || !menu) return;
    const availW = wrap.clientWidth;
    if (!availW || availW < 120) return;

    for (const id of watchToolbarOrder) {
      const btn = $(id);
      if (btn && btn.parentElement !== bar) bar.appendChild(btn);
    }
    anchor.style.display = 'none';
    menu.classList.remove('open');

    if (bar.scrollWidth <= availW) return;

    anchor.style.display = 'block';
    const moreReserve = 48;
    const moved = [];
    for (let i = watchToolbarOrder.length - 1; i >= 1; i--) {
      if (bar.scrollWidth + moreReserve <= availW) break;
      const btn = $(watchToolbarOrder[i]);
      if (!btn || btn.style.display === 'none') continue;
      moved.unshift(btn);
      menu.prepend(btn);
    }
    if (moved.length === 0) anchor.style.display = 'none';
  }
  if ($('btn-watch-more') && $('watch-more-menu')) {
    $('btn-watch-more').onclick = (e) => {
      e.stopPropagation();
      $('watch-more-menu').classList.toggle('open');
    };
    document.addEventListener('click', (e) => {
      const menu = $('watch-more-menu');
      const anchor = $('watch-more-anchor');
      if (menu && menu.classList.contains('open') && anchor && !anchor.contains(e.target)) {
        menu.classList.remove('open');
      }
    });
    $('watch-more-menu').addEventListener('click', () => {
      setTimeout(() => { if ($('watch-more-menu')) $('watch-more-menu').classList.remove('open'); }, 0);
    });
  }
  if (typeof ResizeObserver !== 'undefined' && $('watch-toolbar-wrap')) {
    const tbRo = new ResizeObserver(() => layoutWatchToolbar());
    tbRo.observe($('watch-toolbar-wrap'));
  }
  window.addEventListener('resize', () => layoutWatchToolbar());
  function toggleWatchDescription() {
    const body = $('watch-desc');
    const toggle = $('btn-watch-desc-toggle');
    if (!body || !toggle || toggle.style.display === 'none') return;
    watchDescExpanded = !watchDescExpanded;
    body.classList.toggle('clamped', !watchDescExpanded);
    toggle.textContent = watchDescExpanded ? 'たたむ' : 'もっと見る';
  }
  if ($('btn-watch-desc-toggle')) {
    $('btn-watch-desc-toggle').onclick = (e) => {
      e.stopPropagation();
      toggleWatchDescription();
    };
  }
  $('watch-desc').onclick = (e) => {
    const a = e.target && e.target.closest ? e.target.closest('a.sc-ext-link') : null;
    if (a && a.dataset && a.dataset.extUrl) {
      e.preventDefault();
      e.stopPropagation();
      openExternalLinkInterstitial(a.dataset.extUrl);
      return;
    }
    const sel = window.getSelection && String(window.getSelection());
    if (!sel) toggleWatchDescription();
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
$('btn-short-offline').onclick = () => {
  const item = state.shortsList[state.shortsIdx]; if (!item) return;
  openDownloadChoiceModal({ videoId: item.id, title: item.title, uploaderName: item.uploaderName || '', thumbUrl: resolveImg(item.id, item.thumbnailUrl || item.thumbnail), durationSec: item.duration || 0 });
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
    minimizeToTray: $('set-tray').checked,
    notifySound: $('set-notify-sound') ? $('set-notify-sound').checked : true
  });
  updateQualityBadge();
  const sSec = Number(state.config.seekSeconds || 10);
  if ($('hud-back10')) $('hud-back10').textContent = `-${sSec}s`;
  if ($('hud-fwd10')) $('hud-fwd10').textContent = `+${sSec}s`;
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
$('dock-meta').onclick = () => { showView('music'); };

// ─── Dedicated Music Player, Audio DSP & Download Choice Controller ───
const musicState = {
  filter: 'offline',
  shuffle: false,
  repeat: 'off', // off | all | one
  continuousPlay: true,
  queue: [],
  recommendedTracks: [],
  currentIdx: -1,
  seeking: false,
  lastAudioMeta: null,
  lastAudioStreams: [],
  currentState: null,
  lastProgressSaveAt: 0,
  lastProgressSavedSec: -1
};

let pendingDlItem = null;
let pendingDlMode = 'video';
let pendingDlVidQ = '720p';
let pendingDlAudQ = 'opus_hi';

function openDownloadChoiceModal(item) {
  pendingDlItem = item;
  pendingDlMode = 'video';
  pendingDlVidQ = (state.config && state.config.offlineQuality) || '720p';
  pendingDlAudQ = (window.ScAudioDsp && window.ScAudioDsp.getConfig().audioQuality) || 'opus_hi';
  if (pendingDlAudQ === 'auto') pendingDlAudQ = 'opus_hi';
  const modal = $('modal-dl-choice');
  if (!modal) return;
  if ($('dl-choice-title')) $('dl-choice-title').textContent = item.title || item.videoId;
  syncDownloadChoiceUi();
  modal.classList.add('open');
}

function syncDownloadChoiceUi() {
  document.querySelectorAll('#modal-dl-choice .dl-tab').forEach(b => b.classList.toggle('active', b.dataset.dlmode === pendingDlMode));
  if ($('dl-video-options')) $('dl-video-options').style.display = pendingDlMode === 'video' ? 'grid' : 'none';
  if ($('dl-audio-options')) $('dl-audio-options').style.display = pendingDlMode === 'audio' ? 'grid' : 'none';
  document.querySelectorAll('#dl-video-options .dl-opt-card').forEach(b => b.classList.toggle('active', b.dataset.vidq === pendingDlVidQ));
  document.querySelectorAll('#dl-audio-options .dl-opt-card').forEach(b => b.classList.toggle('active', b.dataset.audq === pendingDlAudQ));
}

document.querySelectorAll('#modal-dl-choice .dl-tab').forEach(b => {
  b.onclick = () => { pendingDlMode = b.dataset.dlmode || 'video'; syncDownloadChoiceUi(); };
});
document.querySelectorAll('#dl-video-options .dl-opt-card').forEach(b => {
  b.onclick = () => { pendingDlVidQ = b.dataset.vidq || '720p'; syncDownloadChoiceUi(); };
});
document.querySelectorAll('#dl-audio-options .dl-opt-card').forEach(b => {
  b.onclick = () => { pendingDlAudQ = b.dataset.audq || 'opus_hi'; syncDownloadChoiceUi(); };
});
if ($('btn-dl-choice-close')) $('btn-dl-choice-close').onclick = () => $('modal-dl-choice').classList.remove('open');
if ($('btn-dl-choice-cancel')) $('btn-dl-choice-cancel').onclick = () => $('modal-dl-choice').classList.remove('open');
if ($('btn-dl-choice-start')) {
  $('btn-dl-choice-start').onclick = async () => {
    if (!pendingDlItem) return;
    $('modal-dl-choice').classList.remove('open');
    const r = await window.ScApp.offlineDownload({
      ...pendingDlItem,
      mode: pendingDlMode,
      quality: pendingDlVidQ,
      audioQuality: pendingDlAudQ
    });
    showToast((r && r.message) || 'ダウンロードを開始しました');
  };
}

document.querySelectorAll('#view-offline [data-offfilter]').forEach(b => {
  b.onclick = () => {
    offlineFilterMode = b.dataset.offfilter || 'all';
    document.querySelectorAll('#view-offline [data-offfilter]').forEach(x => x.classList.toggle('active', x === b));
    renderOfflineView();
  };
});
if ($('btn-offline-open-music')) $('btn-offline-open-music').onclick = () => showView('music');

function buildMusicTrackCatalog() {
  const map = new Map();
  for (const it of (state.offlineItems || [])) {
    if (it.status !== 'done') continue;
    map.set(it.videoId, {
      videoId: it.videoId,
      title: it.title || it.videoId,
      artist: it.uploaderName || 'StreamCast',
      thumbnailUrl: '',
      durationSec: Number(it.durationSec || 0),
      offline: true,
      mediaType: it.mediaType || 'video',
      formatLabel: it.audioLabel || (it.mediaType === 'audio' ? (it.quality || '音楽') : 'オフライン音声')
    });
  }
  if (musicState.filter === 'all' && state.home) {
    const pools = [
      ...(state.home.continueWatching || []),
      ...(state.home.latest || []),
      ...(state.home.trending || []),
      ...(state.home.watchlist || [])
    ];
    for (const v of pools) {
      if (!v || !v.id || map.has(v.id)) continue;
      map.set(v.id, {
        videoId: v.id,
        title: v.title || v.id,
        artist: v.uploaderName || v.uploader_name || 'StreamCast',
        thumbnailUrl: resolveImg(v.id, v.thumbnailUrl || v.thumbnail),
        durationSec: Number(v.duration || 0),
        offline: false,
        mediaType: 'online',
        formatLabel: 'ストリーミング'
      });
    }
  }
  for (const r of (musicState.recommendedTracks || [])) {
    if (!r || !r.videoId || map.has(r.videoId)) continue;
    map.set(r.videoId, r);
  }
  return Array.from(map.values());
}

async function fetchWinMusicRecommendations(videoId) {
  if (!videoId) return;
  try {
    const r = await window.ScApp.api('GET', `/api/videos/${encodeURIComponent(videoId)}/recommendations`);
    const arr = (r && r.ok && Array.isArray(r.data)) ? r.data : [];
    const seen = new Set([videoId]);
    const list = [];
    for (const v of arr) {
      if (!v || !v.id || seen.has(v.id)) continue;
      seen.add(v.id);
      list.push({
        videoId: v.id,
        title: v.title || v.id,
        artist: v.uploader_name || v.uploaderName || 'StreamCast',
        thumbnailUrl: resolveImg(v.id, v.thumbnailUrl || v.thumbnail),
        durationSec: Number(v.duration || 0),
        offline: false,
        mediaType: 'online',
        formatLabel: 'おすすめ'
      });
      if (list.length >= 20) break;
    }
    musicState.recommendedTracks = list;
    if (state.view === 'music') renderMusicView();
  } catch {}
}

function renderMusicView() {
  const tracks = buildMusicTrackCatalog();
  musicState.queue = tracks;
  const listEl = $('music-queue-list');
  if (!listEl) return;
  if (!tracks.length) {
    listEl.innerHTML = `<div style="color:#94a3b8;font-size:12.5px;padding:18px 8px;">${musicState.filter === 'offline' ? 'ダウンロード済みの音楽はありません。「すべて」タブからオンライン再生するか、動画画面から「音楽のみ」をダウンロードしてください。' : '曲が見つかりません。'}</div>`;
  } else {
    listEl.innerHTML = tracks.map((t, idx) => {
      const isCur = state.audioVideoId && state.audioVideoId === t.videoId;
      const thumb = t.thumbnailUrl ? proxyImgUrl(t.thumbnailUrl) : '';
      return `
        <div class="music-track-row ${isCur ? 'playing' : ''}" data-midx="${idx}">
          ${thumb ? `<img class="music-track-thumb" src="${esc(thumb)}" alt="">` : `<div class="music-track-thumb" style="display:flex;align-items:center;justify-content:center;color:#38bdf8;">♪</div>`}
          <div class="music-track-info">
            <div class="music-track-title">${esc(t.title)}</div>
            <div class="music-track-sub">${esc(t.artist)} · ${esc(t.formatLabel)}</div>
          </div>
          ${!t.offline ? `<button type="button" class="btn-ghost music-dl-one" data-midx="${idx}" style="height:28px;padding:0 9px;font-size:11px;">保存</button>` : ''}
        </div>`;
    }).join('');
    listEl.querySelectorAll('.music-track-row').forEach(row => {
      row.onclick = (ev) => {
        if (ev.target && ev.target.closest('.music-dl-one')) return;
        if (isWpGuestLocked()) { showToast('同時視聴中: 曲の切替はホストのみ可能です'); return; }
        const idx = Number(row.dataset.midx);
        const tr = musicState.queue[idx];
        if (tr) {
          musicState.currentIdx = idx;
          playTrackInMusicPlayer(tr, false);
        }
      };
    });
    listEl.querySelectorAll('.music-dl-one').forEach(btn => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        const tr = musicState.queue[Number(btn.dataset.midx)];
        if (!tr) return;
        openDownloadChoiceModal({ videoId: tr.videoId, title: tr.title, uploaderName: tr.artist, thumbUrl: tr.thumbnailUrl, durationSec: tr.durationSec });
        pendingDlMode = 'audio';
        syncDownloadChoiceUi();
      };
    });
  }
  syncMusicStageUi(musicState.currentState);
}

async function playTrackInMusicPlayer(track, openView = true, opts = {}) {
  if (!track || !track.videoId) return;
  if (state.wp.roomId && !state.wp.isHost && !opts.fromParty && !opts.fromPartyModeSwitch && track.videoId !== state.watchVideoId) {
    showToast('同時視聴中: 曲の切替はホストのみ可能です');
    return;
  }
  const prevWatchVid = state.watchVideoId;
  const isPartyModeSwitch = Boolean(state.wp.roomId && (opts.fromPartyModeSwitch || track.videoId === prevWatchVid));
  const isHostTrackSwitch = Boolean(state.wp.roomId && state.wp.isHost && !opts.fromParty && track.videoId !== prevWatchVid);

  // 切替中に watchVid.pause() で Watch Party に誤停止やゲストロックが発火しないようガード
  if (state.wp.roomId) {
    state.wp.suppressSync = true;
    state.wp.switchingVideo = true;
    if (state.wp.suppressTimer) { clearTimeout(state.wp.suppressTimer); state.wp.suppressTimer = null; }
  }
  // 動画プレイヤー (HLS / ダイレクト) の裏バッファ受信を完全停止してから音楽モードへ切り替え
  if (typeof stopWatchPlayback === 'function') {
    stopWatchPlayback(true);
  } else if (watchVid && !watchVid.paused) {
    watchVid.pause();
  }
  state.watchVideoId = track.videoId;
  const dspCfg = window.ScAudioDsp ? window.ScAudioDsp.getConfig() : null;
  const caps = window.ScAudioDsp ? window.ScAudioDsp.detectClientCapabilities() : { atmos: false };
  const desiredAutoPlay = opts.autoPlay !== undefined
    ? Boolean(opts.autoPlay)
    : !(state.wp.roomId && !state.wp.isHost && state.wp.lastAuthState && !state.wp.lastAuthState.playing);
  const r = await window.ScApp.startBgAudio({
    videoId: track.videoId,
    title: track.title || track.videoId,
    artist: track.artist || 'StreamCast',
    thumbnailUrl: track.thumbnailUrl || '',
    positionSec: Number(track.positionSec || 0),
    autoPlay: desiredAutoPlay,
    dspConfig: dspCfg,
    audioProfile: (dspCfg && dspCfg.audioQuality) || 'auto',
    supportsAtmos: Boolean(caps.atmos),
    forceOnline: Boolean(opts.forceOnline || state.wp.roomId)
  });
  if (r && r.ok) {
    if (r.audioMeta) musicState.lastAudioMeta = r.audioMeta;
    if (r.audioStreams) musicState.lastAudioStreams = r.audioStreams;
    const foundIdx = musicState.queue.findIndex(x => x.videoId === track.videoId);
    if (foundIdx >= 0) musicState.currentIdx = foundIdx;
    if (openView) showView('music');
    else if (state.view === 'music') renderMusicView();
    if (!track.offline) fetchWinMusicRecommendations(track.videoId);
    if (state.wp.roomId) {
      if (state.wp.connected) window.ScApp.wpSend({ type: 'party_mode', playbackMode: 'audio' });
      wpUpdateUi();
      setTimeout(() => {
        state.wp.switchingVideo = false;
        state.wp.suppressSync = false;
        if (!state.wp.roomId || !state.wp.connected) return;
        if (state.wp.isHost) {
          if (isHostTrackSwitch) {
            wpEmitSync('video_change', true, {
              videoId: track.videoId,
              playing: desiredAutoPlay,
              currentTime: Number(track.positionSec || 0),
              playbackRate: 1
            });
          } else if (isPartyModeSwitch) {
            wpEmitSync('mode_switch', false, {
              videoId: track.videoId,
              playing: desiredAutoPlay,
              currentTime: Number(track.positionSec || 0),
              playbackRate: 1
            });
          }
        } else if (state.wp.lastAuthState && state.wp.lastAuthState.videoId === track.videoId) {
          wpApplyRemoteSync({ ...state.wp.lastAuthState, force: true, reason: 'resync' });
        } else {
          window.ScApp.wpSend({ type: 'party_request_sync' });
        }
      }, 380);
    }
  } else {
    if (state.wp.roomId) {
      state.wp.switchingVideo = false;
      state.wp.suppressSync = false;
    }
    showToast('音楽の再生に失敗しました');
  }
}

function playNextMusicTrack(step = 1) {
  const q = musicState.queue.length ? musicState.queue : buildMusicTrackCatalog();
  musicState.queue = q;
  if (!q.length) return;
  let cur = q.findIndex(x => x.videoId === state.audioVideoId);
  if (cur < 0) cur = musicState.currentIdx;
  let nextIdx;
  if (musicState.shuffle && q.length > 1) {
    do { nextIdx = Math.floor(Math.random() * q.length); } while (nextIdx === cur);
  } else {
    nextIdx = (cur + step + q.length) % q.length;
  }
  musicState.currentIdx = nextIdx;
  playTrackInMusicPlayer(q[nextIdx], false);
}

function syncMusicStageUi(st) {
  if (!$('music-title')) return;
  if (!st || !st.active) {
    $('music-play-icon').innerHTML = '<polygon points="7,4 20,12 7,20"/>';
    if ($('btn-music-to-video')) $('btn-music-to-video').style.display = 'none';
    return;
  }
  $('music-title').textContent = st.title || '音声再生中';
  $('music-artist').textContent = st.artist || 'StreamCast';
  $('music-format-badge').textContent = st.formatLabel || (st.offline ? 'オフライン音声' : 'ストリーミング');
  const art = $('music-art');
  const ph = $('music-art-placeholder');
  const amb = $('music-ambient-bg');
  if (st.thumbnailUrl) {
    const u = st.thumbnailUrl.startsWith('file://') ? st.thumbnailUrl : proxyImgUrl(st.thumbnailUrl);
    art.src = u;
    art.classList.add('loaded');
    if (ph) ph.style.display = 'none';
    if (amb) amb.style.backgroundImage = `url("${u.replace(/"/g, '%22')}")`;
  } else {
    art.classList.remove('loaded');
    if (ph) ph.style.display = 'block';
    if (amb) amb.style.backgroundImage = '';
  }
  $('music-play-icon').innerHTML = st.playing
    ? '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>'
    : '<polygon points="7,4 20,12 7,20"/>';
  if (!musicState.seeking && st.duration > 0) {
    $('music-seek').max = String(st.duration);
    $('music-seek').value = String(st.currentTime || 0);
  }
  $('music-cur').textContent = fmtDur(st.currentTime);
  $('music-dur').textContent = fmtDur(st.duration);
  if ($('btn-music-to-video')) $('btn-music-to-video').style.display = st.videoId ? '' : 'none';
}

document.querySelectorAll('#view-music [data-musicfilter]').forEach(b => {
  b.onclick = () => {
    musicState.filter = b.dataset.musicfilter || 'offline';
    document.querySelectorAll('#view-music [data-musicfilter]').forEach(x => x.classList.toggle('active', x === b));
    renderMusicView();
  };
});
if ($('btn-music-play')) $('btn-music-play').onclick = () => {
  if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
  if (!state.audioVideoId && musicState.queue.length) {
    playTrackInMusicPlayer(musicState.queue[0], false);
  } else {
    window.ScApp.audioToggle();
  }
};
if ($('btn-music-prev')) $('btn-music-prev').onclick = () => {
  if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
  playNextMusicTrack(-1);
};
if ($('btn-music-next')) $('btn-music-next').onclick = () => {
  if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
  playNextMusicTrack(1);
};
if ($('btn-music-shuffle')) $('btn-music-shuffle').onclick = () => {
  musicState.shuffle = !musicState.shuffle;
  $('btn-music-shuffle').classList.toggle('active', musicState.shuffle);
};
if ($('btn-music-autoplay')) $('btn-music-autoplay').onclick = () => {
  musicState.continuousPlay = !musicState.continuousPlay;
  $('btn-music-autoplay').classList.toggle('active', musicState.continuousPlay);
  $('btn-music-autoplay').textContent = musicState.continuousPlay ? '連続再生 ON' : '連続再生 OFF';
  showToast(musicState.continuousPlay ? '連続再生 ON（おすすめを自動再生）' : '連続再生 OFF（この曲で停止）');
};
if ($('btn-music-wp-modal')) $('btn-music-wp-modal').onclick = () => openWatchPartyModal();
if ($('btn-music-wp-leave')) $('btn-music-wp-leave').onclick = () => wpLeaveRoom(false);
if ($('btn-music-repeat')) $('btn-music-repeat').onclick = () => {
  musicState.repeat = musicState.repeat === 'off' ? 'all' : (musicState.repeat === 'all' ? 'one' : 'off');
  $('btn-music-repeat').classList.toggle('active', musicState.repeat !== 'off');
  showToast(musicState.repeat === 'one' ? '1曲リピート' : (musicState.repeat === 'all' ? '全曲リピート' : 'リピート解除'));
};
if ($('music-seek')) {
  $('music-seek').oninput = () => {
    if (isWpGuestLocked()) return;
    musicState.seeking = true;
    $('music-cur').textContent = fmtDur(Number($('music-seek').value));
  };
  $('music-seek').onchange = () => {
    musicState.seeking = false;
    if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
    window.ScApp.audioSeek(Number($('music-seek').value));
  };
}
if ($('music-vol')) $('music-vol').oninput = () => window.ScApp.audioVolume(Number($('music-vol').value));
if ($('btn-music-to-video')) $('btn-music-to-video').onclick = () => {
  if (!state.audioVideoId) return;
  const vid = state.audioVideoId;
  const titleHint = (musicState.currentState && musicState.currentState.title) || '';
  const curSec = Math.max(0, Number((musicState.currentState && musicState.currentState.currentTime) || 0));
  if (state.wp.roomId) {
    state.wp.suppressSync = true;
    state.wp.switchingVideo = true;
  }
  window.ScApp.audioStop();
  openVideo(vid, titleHint, { startSec: curSec, fromParty: Boolean(state.wp.roomId), forceReload: true });
};
if ($('btn-music-dsp')) $('btn-music-dsp').onclick = () => openWindowsDspModal(state.audioVideoId);

async function openWindowsDspModal(targetVid) {
  if (!window.ScAudioDsp) return;
  try { const targetEl = winDirectDualAudioEl || watchVid; if (targetEl) window.ScAudioDsp.attach(targetEl); } catch {}
  let meta = musicState.lastAudioMeta;
  let tiers = musicState.lastAudioStreams;
  if (targetVid) {
    try {
      const r = await window.ScApp.api('GET', `/api/videos/${encodeURIComponent(targetVid)}/audio-profiles`);
      if (r && r.ok && r.data) {
        meta = r.data.meta || meta;
        tiers = Array.isArray(r.data.tiers) ? r.data.tiers : tiers;
      }
    } catch {}
  }
  window.ScAudioDsp.openModal({
    audioMeta: meta,
    audioTiers: tiers,
    onQualityChange: (qId) => {
      if (state.audioVideoId && musicState.currentState && !musicState.currentState.offline) {
        const cur = musicState.currentState;
        playTrackInMusicPlayer({
          videoId: cur.videoId,
          title: cur.title,
          artist: cur.artist,
          thumbnailUrl: cur.thumbnailUrl,
          positionSec: cur.currentTime || 0
        }, false, { forceOnline: true });
      }
    }
  });
}

if (window.ScAudioDsp) {
  window.ScAudioDsp.configureServerSync({
    getSettings: async () => {
      if (!state.config || !state.config.authToken) return null;
      const r = await window.ScApp.api('GET', '/api/user/player-settings');
      return (r && r.ok && r.data && r.data.settings && r.data.settings.audioDsp) ? r.data.settings.audioDsp : null;
    },
    saveSettings: async (audioDsp) => {
      if (!state.config || !state.config.authToken) return;
      await window.ScApp.api('PUT', '/api/user/player-settings', { settings: { audioDsp } });
    }
  });
  window.ScAudioDsp.subscribe((cfg) => {
    if (window.ScApp && window.ScApp.audioDspUpdate) window.ScApp.audioDspUpdate(cfg);
    try { const targetEl = winDirectDualAudioEl || watchVid; if (targetEl) window.ScAudioDsp.attach(targetEl); } catch {}
  });
}

window.ScApp.onAudioState((st) => {
  const prevSt = musicState.currentState;
  musicState.currentState = st;
  const active = Boolean(st && st.active);
  document.body.classList.toggle('has-audio', active);
  if (!active) {
    state.audioVideoId = '';
    syncMusicStageUi(st);
    return;
  }
  state.audioVideoId = st.videoId || '';
  $('dock-title').textContent = st.title || '音声再生中';
  $('dock-sub').textContent = `${st.artist || 'StreamCast'} · ${st.formatLabel || '音楽再生'}`;
  if (st.thumbnailUrl) $('dock-thumb').src = st.thumbnailUrl.startsWith('file://') ? st.thumbnailUrl : proxyImgUrl(st.thumbnailUrl);
  $('dock-play-icon').innerHTML = st.playing
    ? '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>'
    : '<polygon points="7,4 20,12 7,20"/>';
  if (!state.dockSeeking && st.duration > 0) { dockSeek.max = String(st.duration); dockSeek.value = String(st.currentTime || 0); }
  $('dock-cur').textContent = fmtDur(st.currentTime);
  $('dock-dur').textContent = fmtDur(st.duration);
  syncMusicStageUi(st);

  // 音楽再生中も 20 秒ごとにサーバーへ視聴進捗を同期
  const nowMs = Date.now();
  if (state.user && st.playing && !st.offline && st.videoId && st.currentTime > 3 &&
      (nowMs - (musicState.lastProgressSaveAt || 0)) >= 20000 &&
      Math.abs(st.currentTime - (musicState.lastProgressSavedSec || -1)) >= 5) {
    musicState.lastProgressSaveAt = nowMs;
    musicState.lastProgressSavedSec = st.currentTime;
    window.ScApp.api('POST', `/api/app/videos/${encodeURIComponent(st.videoId)}/heartbeat`, {
      position: st.currentTime,
      duration: st.duration || 0,
      isPartyGuest: Boolean(state.wp.roomId && !state.wp.isHost)
    });
  }

  // Watch Party 参加中の音声モード双方向同期
  if (state.wp.roomId && state.wp.connected && !state.wp.switchingVideo && !state.wp.suppressSync && isWpAudioModeActive()) {
    const evKind = st.event || '';
    if (state.wp.isHost) {
      if (evKind === 'play' || evKind === 'playing' || evKind === 'pause' || evKind === 'seeked' || evKind === 'ratechange') {
        wpEmitSync(evKind, evKind !== 'ratechange');
      } else if (prevSt && prevSt.videoId === st.videoId && prevSt.playing !== st.playing) {
        wpEmitSync(st.playing ? 'play' : 'pause', true);
      }
    } else if (evKind === 'loadedmetadata' && state.wp.pendingSync && state.wp.pendingSync.videoId === st.videoId) {
      const pend = state.wp.pendingSync;
      state.wp.pendingSync = null;
      wpApplyRemoteSync({ ...pend, force: true });
    }
  }

  if (st.ended) {
    if (winSleepState.mode === 'end') {
      setWinSleepTimer('off');
      showToast('スリープタイマーで再生を停止しました');
      return;
    }
    if (isWpGuestLocked()) return;
    if (musicState.repeat === 'one') {
      window.ScApp.audioSeek(0);
      window.ScApp.audioSetPlaying(true);
    } else if (musicState.repeat === 'all' || (musicState.continuousPlay && musicState.queue.length > 1)) {
      playNextMusicTrack(1);
    }
  }
});

// ─── 途中再開「最初から」ピル & スリープタイマー (動画・音楽共通) ───
let winResumePillTimer = null;
function showWinResumePill(sec) {
  const el = $('win-resume-pill');
  const txt = $('win-resume-pill-text');
  if (!el || !txt) return;
  txt.textContent = `${fmtDur(sec)} から再開`;
  el.style.display = 'inline-flex';
  clearTimeout(winResumePillTimer);
  winResumePillTimer = setTimeout(hideWinResumePill, 6500);
}
function hideWinResumePill() {
  clearTimeout(winResumePillTimer);
  if ($('win-resume-pill')) $('win-resume-pill').style.display = 'none';
}
if ($('btn-win-resume-close')) $('btn-win-resume-close').onclick = (e) => { if (e) e.stopPropagation(); hideWinResumePill(); };
if ($('btn-win-resume-zero')) $('btn-win-resume-zero').onclick = (e) => {
  if (e) e.stopPropagation();
  hideWinResumePill();
  if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
  if (winCompatMode && typeof seekWinCompatTo === 'function') seekWinCompatTo(0);
  else watchVid.currentTime = 0;
  watchVid.play().catch(() => {});
  if (state.watchVideoId) window.ScApp.api('DELETE', `/api/app/videos/${encodeURIComponent(state.watchVideoId)}/progress`);
  showToast('最初から再生します');
};

const winSleepState = { mode: 'off', endAt: 0, timer: null };
const WIN_SLEEP_CYCLE = ['off', '15', '30', '45', '60', 'end'];
function updateWinSleepUi() {
  const label = winSleepState.mode === 'off'
    ? 'スリープ'
    : (winSleepState.mode === 'end'
      ? 'スリープ: 終了時'
      : `スリープ: ${Math.max(1, Math.ceil((winSleepState.endAt - Date.now()) / 60000))}分`);
  ['btn-watch-sleep', 'btn-music-sleep'].forEach((id) => {
    const b = $(id);
    if (!b) return;
    b.textContent = label;
    b.classList.toggle('active', winSleepState.mode !== 'off');
  });
}
function setWinSleepTimer(mode) {
  if (winSleepState.timer) { clearInterval(winSleepState.timer); winSleepState.timer = null; }
  winSleepState.mode = mode;
  winSleepState.endAt = 0;
  if (mode === 'off') {
    updateWinSleepUi();
    return;
  }
  if (mode !== 'end') {
    const mins = parseInt(mode, 10) || 15;
    winSleepState.endAt = Date.now() + mins * 60 * 1000;
    winSleepState.timer = setInterval(() => {
      if (Date.now() >= winSleepState.endAt) {
        setWinSleepTimer('off');
        if (!watchVid.paused) watchVid.pause();
        if (musicState.currentState && musicState.currentState.playing) window.ScApp.audioSetPlaying(false);
        showToast('スリープタイマーで再生を停止しました');
      } else {
        updateWinSleepUi();
      }
    }, 15000);
  }
  updateWinSleepUi();
}
function cycleWinSleepTimer() {
  const idx = WIN_SLEEP_CYCLE.indexOf(winSleepState.mode);
  const next = WIN_SLEEP_CYCLE[(idx + 1) % WIN_SLEEP_CYCLE.length];
  setWinSleepTimer(next);
  const msg = next === 'off' ? 'スリープタイマー OFF' : (next === 'end' ? 'スリープタイマー: 再生終了時に停止' : `スリープタイマー: ${next}分後に停止`);
  showToast(msg);
}
if ($('btn-watch-sleep')) $('btn-watch-sleep').onclick = cycleWinSleepTimer;
if ($('btn-music-sleep')) $('btn-music-sleep').onclick = cycleWinSleepTimer;
watchVid.addEventListener('ended', () => {
  if (winSleepState.mode === 'end') {
    setWinSleepTimer('off');
    showToast('スリープタイマーで再生を停止しました');
  }
});
window.ScApp.onOfflineUpdated((list) => {
  state.offlineItems = list || [];
  if (state.view === 'offline') renderOfflineView();
  if (state.view === 'music') renderMusicView();
});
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
if ($('nav-tv-mode')) $('nav-tv-mode').onclick = () => enterTvMode();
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
  if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); const prev = state.history.pop(); if (prev) showView(prev, false); return; }
  if (e.key === 'Escape') {
    const openModal = document.querySelector('.modal-backdrop.open');
    if (openModal) { openModal.classList.remove('open'); return; }
  }
  if (e.key === 'F5') { e.preventDefault(); loadBootstrapAndHome(); return; }
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); $('global-search').focus(); $('global-search').select(); return; }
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
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      watchVid.muted = false;
      watchVid.volume = Math.min(1, Number((watchVid.volume + 0.1).toFixed(2)));
      showToast(`音量 ${Math.round(watchVid.volume * 100)}%`);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      watchVid.volume = Math.max(0, Number((watchVid.volume - 0.1).toFixed(2)));
      showToast(`音量 ${Math.round(watchVid.volume * 100)}%`);
    } else if (e.key === '>' || e.key === '<') {
      if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
      const speeds = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
      const cur = Number(watchVid.playbackRate || 1);
      const next = e.key === '>' ? (speeds.find((s) => s > cur + 0.01) || 2) : ([...speeds].reverse().find((s) => s < cur - 0.01) || 0.5);
      watchVid.playbackRate = next;
      showToast(`再生速度 ${next}x`);
    } else if (/^[0-9]$/.test(e.key) && watchVid.duration > 0) {
      if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
      watchVid.currentTime = (parseInt(e.key, 10) / 10) * watchVid.duration;
      showToast(`${parseInt(e.key, 10) * 10}%`);
    }
    else if (e.key.toLowerCase() === 'm') { watchVid.muted = !watchVid.muted; }
    else if (e.key.toLowerCase() === 'c') { if (window.ScPlayerPro) window.ScPlayerPro.toggleSubtitleQuick(); }
    else if (e.key.toLowerCase() === 't') { if (window.ScPlayerPro) window.ScPlayerPro.toggleTheater(); }
    else if (e.key.toLowerCase() === 'i') { if (window.ScPlayerPro) window.ScPlayerPro.toggleStats(); }
    else if (e.key.toLowerCase() === 'f') { if (document.fullscreenElement) document.exitFullscreen(); else watchStage.requestFullscreen().catch(() => {}); }
  } else if (state.view === 'music') {
    const ast = musicState.currentState;
    if (e.key === ' ' || e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
      window.ScApp.audioToggle();
    } else if (e.key === 'ArrowLeft' || e.key.toLowerCase() === 'j') {
      e.preventDefault();
      if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
      const d = e.key === 'ArrowLeft' ? 5 : 10;
      window.ScApp.audioSeek(Math.max(0, Number(ast && ast.currentTime || 0) - d));
    } else if (e.key === 'ArrowRight' || e.key.toLowerCase() === 'l') {
      e.preventDefault();
      if (isWpGuestLocked()) { showToast('同時視聴中: シークはホストのみ可能です'); return; }
      const d = e.key === 'ArrowRight' ? 5 : 10;
      window.ScApp.audioSeek(Math.max(0, Number(ast && ast.currentTime || 0) + d));
    } else if (e.key.toLowerCase() === 'n') {
      if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
      playNextMusicTrack(1);
    } else if (e.key.toLowerCase() === 'p') {
      if (isWpGuestLocked()) { showToast('同時視聴中: 操作はホストのみ可能です'); return; }
      playNextMusicTrack(-1);
    }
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
  if (state.wp.driftLoopTimer) { clearInterval(state.wp.driftLoopTimer); state.wp.driftLoopTimer = null; }
  if (state.wp.nudgeTimer) { clearTimeout(state.wp.nudgeTimer); state.wp.nudgeTimer = null; }
  if (state.wp.suppressTimer) { clearTimeout(state.wp.suppressTimer); state.wp.suppressTimer = null; }
}

function isWpAudioModeActive() {
  return Boolean(
    state.audioVideoId &&
    musicState.currentState &&
    musicState.currentState.active &&
    (state.view === 'music' || (!watchVid.src && !state.watchHls))
  );
}

function wpStartHostHeartbeat() {
  if (state.wp.heartbeatTimer) clearInterval(state.wp.heartbeatTimer);
  state.wp.heartbeatTimer = setInterval(() => {
    const activeVid = isWpAudioModeActive() ? state.audioVideoId : state.watchVideoId;
    if (!state.wp.roomId || !state.wp.connected || state.wp.switchingVideo || !activeVid) return;
    if (state.wp.isHost) {
      wpEmitSync('heartbeat', false);
    } else if (state.wp.lastAuthState && (state.watchMediaReadyOnce || isWpAudioModeActive())) {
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
    btn.textContent = joined ? `同時視聴 (${Math.max(1, state.wp.memberCount)}人)` : '同時視聴';
    if (typeof layoutWatchToolbar === 'function') requestAnimationFrame(layoutWatchToolbar);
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
  const mWpBar = $('music-wp-bar');
  if (mWpBar) {
    mWpBar.style.display = joined ? 'flex' : 'none';
    const mWpStatus = $('music-wp-status');
    if (mWpStatus && joined) {
      const roleTxt = !state.wp.connected ? '再接続中...' : (state.wp.isHost ? 'ホスト' : `${state.wp.hostName || 'ホスト'}と同期中`);
      mWpStatus.textContent = `同時視聴 (${Math.max(1, state.wp.memberCount)}人) · ${roleTxt}`;
    }
  }
}

function isWinAdminUser() {
  return Boolean(state.user && state.user.role === 'admin');
}

function wpUpdateDriftBadge(driftSec, trackingSource = '', appliedRate = null, hostRate = 1) {
  const el = $('wp-drift-badge');
  if (!el || !state.wp.roomId || state.wp.isHost || !isWinAdminUser()) {
    if (el) el.style.display = 'none';
    return;
  }
  el.style.display = 'inline-block';
  const driftMs = Math.round(driftSec * 1000);
  const absMs = Math.abs(driftMs);
  const sign = driftMs >= 0 ? '+' : '-';
  const rateTag = (appliedRate && Math.abs(appliedRate - hostRate) >= 0.008) ? ` · ${appliedRate.toFixed(2)}x` : '';
  el.textContent = absMs < 60
    ? `同期中 ${sign}${absMs}ms`
    : `誤差 ${sign}${absMs}ms${rateTag}`;
  el.className = absMs < 80 ? 'wp-badge ok' : 'wp-badge warn';
}

let wpLastRateChangeAt = 0;
function wpBufferedAheadSec() {
  try {
    if (isWpAudioModeActive()) return 99;
    const t = watchVid.currentTime || 0;
    const b = watchVid.buffered;
    for (let i = 0; i < b.length; i++) {
      if (t >= b.start(i) - 0.1 && t <= b.end(i)) return Math.max(0, b.end(i) - t);
    }
    return 0;
  } catch { return 99; }
}

function wpSetSmoothPlaybackRate(nextRate, immediate = false) {
  try {
    const quantized = Math.round(nextRate * 100) / 100;
    const nowMs = Date.now();
    if (!immediate && (nowMs - wpLastRateChangeAt) < 1500) return;
    if (isWpAudioModeActive()) {
      const curR = Number((musicState.currentState && musicState.currentState.playbackRate) || 1);
      if (Math.abs(curR - quantized) >= 0.01) {
        wpLastRateChangeAt = nowMs;
        state.wp.suppressSync = true;
        window.ScApp.audioRate(quantized);
        if (state.wp.suppressTimer) clearTimeout(state.wp.suppressTimer);
        state.wp.suppressTimer = setTimeout(() => { state.wp.suppressSync = false; }, 160);
      }
      return;
    }
    if ('preservesPitch' in watchVid) watchVid.preservesPitch = true;
    if ('webkitPreservesPitch' in watchVid) watchVid.webkitPreservesPitch = true;
    if (Math.abs((watchVid.playbackRate || 1) - quantized) >= 0.01) {
      wpLastRateChangeAt = nowMs;
      state.wp.suppressSync = true;
      watchVid.playbackRate = quantized;
      if (state.wp.suppressTimer) clearTimeout(state.wp.suppressTimer);
      state.wp.suppressTimer = setTimeout(() => { state.wp.suppressSync = false; }, 140);
    }
  } catch {}
}

function wpRunContinuousDriftControl() {
  if (!state.wp.roomId || state.wp.isHost || !state.wp.lastAuthState || state.wp.switchingVideo) return;
  const inAudio = isWpAudioModeActive();
  if (!inAudio && (!state.watchMediaReadyOnce || watchVid.readyState < 2)) return;
  if (inAudio && (!musicState.currentState || !musicState.currentState.active)) return;
  const auth = state.wp.lastAuthState;
  const hostRate = Math.max(0.25, Math.min(4, Number(auth.playbackRate) || 1));
  const targetTime = wpComputeTargetTime(auth);
  const curTime = inAudio ? (Number(musicState.currentState.currentTime) || 0) : (watchVid.currentTime || 0);
  const rawDrift = targetTime - curTime;

  if (!auth.playing) {
    state.wp.smoothedDriftSec = 0;
    wpSetSmoothPlaybackRate(hostRate, Math.abs((watchVid.playbackRate || 1) - hostRate) > 0.08);
    wpUpdateDriftBadge(rawDrift, auth.trackingSource, hostRate, hostRate);
    return;
  }
  const isPausedNow = inAudio ? !musicState.currentState.playing : watchVid.paused;
  if (isPausedNow) {
    // オーナー再生中なのにゲストが停止したままになっていたら、オーナーの一時停止なしで自動同期＆再生開始する
    const nowUnstick = Date.now();
    if ((nowUnstick - (state.wp.lastHardSeekAt || 0)) >= 1200) {
      state.wp.suppressSync = true;
      if (Math.abs(rawDrift) >= 0.35) {
        if (inAudio) window.ScApp.audioSeek(targetTime);
        else watchVid.currentTime = targetTime;
        state.wp.lastHardSeekAt = nowUnstick;
        state.wp.smoothedDriftSec = 0;
      }
      wpSetSmoothPlaybackRate(hostRate, Math.abs((watchVid.playbackRate || 1) - hostRate) > 0.08);
      if (inAudio) window.ScApp.audioSetPlaying(true);
      else watchVid.play().catch(() => {});
      if (state.wp.suppressTimer) clearTimeout(state.wp.suppressTimer);
      state.wp.suppressTimer = setTimeout(() => { state.wp.suppressSync = false; }, 420);
    }
    if (state.wp.connected && (!state.wp.lastDriftReportAt || (nowUnstick - state.wp.lastDriftReportAt) >= 2000)) {
      state.wp.lastDriftReportAt = nowUnstick;
      window.ScApp.wpSend({
        type: 'party_drift_report',
        driftMs: Math.round(rawDrift * 1000),
        appliedRate: Number(hostRate.toFixed(3)),
        rttMs: Math.round(state.wp.rttMs || 0),
        playing: false,
        buffering: !inAudio && watchVid.readyState < 3
      });
    }
    return;
  }

  const prev = Number(state.wp.smoothedDriftSec) || 0;
  const smoothed = Math.abs(rawDrift) > 1.2 ? rawDrift : (prev * 0.35 + rawDrift * 0.65);
  state.wp.smoothedDriftSec = smoothed;
  const absDrift = Math.abs(smoothed);
  const nowMs = Date.now();
  let appliedRate = hostRate;

  if (Math.abs(rawDrift) >= 2.50 && (nowMs - state.wp.lastHardSeekAt) >= 6000) {
    // 大きなズレのみハードシーク (遅れている場合は読込時間分を先取りして再ストールを防止)
    state.wp.suppressSync = true;
    const seekTo = rawDrift > 0 ? targetTime + 0.35 : targetTime;
    if (inAudio) window.ScApp.audioSeek(seekTo);
    else watchVid.currentTime = seekTo;
    state.wp.lastHardSeekAt = nowMs;
    state.wp.smoothedDriftSec = 0;
    wpSetSmoothPlaybackRate(hostRate, true);
    if (state.wp.suppressTimer) clearTimeout(state.wp.suppressTimer);
    state.wp.suppressTimer = setTimeout(() => { state.wp.suppressSync = false; }, 600);
  } else if (absDrift >= 0.15 && wpBufferedAheadSec() >= 1.2) {
    // デッドバンド 0.15s 超でのみ最大 ±5% の緩やかなレート補正 (映像・音声のカクつきを排除)
    const gain = Math.max(-0.05, Math.min(0.05, smoothed * 0.05));
    appliedRate = Math.max(0.5, Math.min(2.0, hostRate * (1 + gain)));
    wpSetSmoothPlaybackRate(appliedRate);
  } else {
    appliedRate = hostRate;
    wpSetSmoothPlaybackRate(hostRate, Math.abs((watchVid.playbackRate || 1) - hostRate) > 0.08);
  }

  wpUpdateDriftBadge(smoothed, auth.trackingSource, appliedRate, hostRate);
  if (state.wp.connected && (!state.wp.lastDriftReportAt || (nowMs - state.wp.lastDriftReportAt) >= 2000)) {
    state.wp.lastDriftReportAt = nowMs;
    window.ScApp.wpSend({
      type: 'party_drift_report',
      driftMs: Math.round(smoothed * 1000),
      appliedRate: Number(appliedRate.toFixed(3)),
      rttMs: Math.round(state.wp.rttMs || 0),
      playing: !isPausedNow,
      buffering: !inAudio && watchVid.readyState < 3
    });
  }
}

function wpStartDriftLoop() {
  if (state.wp.driftLoopTimer) clearInterval(state.wp.driftLoopTimer);
  state.wp.driftLoopTimer = setInterval(wpRunContinuousDriftControl, 500);
}

function wpRenderMembers(members) {
  const bar = $('wp-members-bar');
  if (!bar) return;
  if (!Array.isArray(members) || members.length === 0) {
    bar.style.display = 'none';
    return;
  }
  const showAdminDrift = isWinAdminUser();
  bar.style.display = 'flex';
  bar.innerHTML = members.map((m) => {
    const canTransfer = state.wp.isHost && !m.isHost && m.id;
    let dTag = '';
    if (showAdminDrift && !m.isHost && typeof m.driftMs === 'number') {
      const absD = Math.abs(m.driftMs);
      const cls = absD < 80 ? 'ok' : (absD < 250 ? 'warn' : 'bad');
      const rttTxt = m.rttMs > 0 ? ` · RTT ${m.rttMs}ms` : '';
      dTag = ` <span class="wp-drift-chip ${cls}">${m.driftMs >= 0 ? '+' : ''}${m.driftMs}ms${rttTxt}</span>`;
    }
    const audBadge = m.audioMode ? ' · 音声' : '';
    return `<span class="wp-member-chip ${m.isHost ? 'host' : ''}">${esc(m.name || 'ゲスト')}${m.isHost ? ' · ホスト' : ''}${audBadge}${dTag}${canTransfer ? `<button type="button" data-wptransfer="${esc(m.id)}">権限譲渡</button>` : ''}</span>`;
  }).join('');
  bar.querySelectorAll('[data-wptransfer]').forEach((btn) => {
    btn.onclick = () => {
      if (!state.wp.isHost || !state.wp.connected) return;
      window.ScApp.wpSend({ type: 'party_transfer_host', targetMemberId: btn.dataset.wptransfer });
    };
  });
}

function showWinWpChatToast(name, text, isHost = false) {
  const overlay = $('wp-chat-toast-overlay');
  if (!overlay || !text) return;
  while (overlay.children.length >= 4) {
    overlay.firstElementChild.remove();
  }
  const el = document.createElement('div');
  el.className = 'wp-chat-toast-item';
  el.innerHTML = `<div class="wp-chat-toast-author ${isHost ? 'host' : ''}">${esc(name || 'ゲスト')}</div><div>${esc(text)}</div>`;
  overlay.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    el.classList.add('fade');
    setTimeout(() => { try { el.remove(); } catch {} }, 320);
  }, 5500);
}

function wpAppendChat(name, text, isHost = false, ts = '') {
  const box = $('wp-chat-msgs');
  if (box) {
    const line = document.createElement('div');
    line.className = 'wp-chat-line';
    line.innerHTML = `<span class="wp-chat-author ${isHost ? 'host' : ''}">${esc(name || 'ゲスト')}</span><span>${esc(text || '')}</span>${ts ? `<span class="wp-chat-ts">${esc(ts)}</span>` : ''}`;
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
  }
  if (name !== 'システム') {
    showWinWpChatToast(name, text, isHost);
  }
}

function wpEmitSync(reason = 'event', force = false, override = null) {
  if (!state.wp.roomId || !state.wp.isHost || !state.wp.connected || state.wp.suppressSync) return;
  if (state.wp.switchingVideo && !override) return;
  const inAudio = isWpAudioModeActive();
  const ast = musicState.currentState;
  const isReady = inAudio ? Boolean(ast && ast.active) : (watchVid.readyState >= 3);
  const computedPlaying = (override && typeof override.playing === 'boolean')
    ? override.playing
    : (inAudio ? Boolean(ast && ast.playing) : (!watchVid.paused && (reason !== 'heartbeat' || isReady)));
  const computedTime = (override && typeof override.currentTime === 'number')
    ? override.currentTime
    : (inAudio ? (Number(ast && ast.currentTime) || 0) : getWinPlaybackTime());
  const computedRate = (override && typeof override.playbackRate === 'number')
    ? override.playbackRate
    : (inAudio ? (Number(ast && ast.playbackRate) || 1) : (watchVid.playbackRate || 1));
  const computedMode = inAudio ? 'audio' : (state.watchIsDirectPlay ? 'direct' : 'video');
  window.ScApp.wpSend({
    type: 'party_sync',
    videoId: (override && override.videoId) || (inAudio ? state.audioVideoId : state.watchVideoId) || '',
    playing: computedPlaying,
    currentTime: computedTime,
    playbackRate: computedRate,
    playbackMode: computedMode,
    reason,
    force: Boolean(force)
  });
}

function wpApplyRemoteSync(msg) {
  if (state.wp.isHost) return;
  const inAudio = isWpAudioModeActive();
  const activeVid = inAudio ? state.audioVideoId : state.watchVideoId;
  const nextAuth = {
    videoId: msg.videoId || activeVid || '',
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

  // ホストが別動画を再生中、またはルームID単独参加時は自動で同じ動画を開く（音楽モード中は音楽のまま曲切替！）
  if (nextAuth.videoId && nextAuth.videoId !== activeVid) {
    state.wp.pendingSync = nextAuth;
    if (inAudio) {
      const targetPos = wpComputeTargetTime(nextAuth);
      playTrackInMusicPlayer({
        videoId: nextAuth.videoId,
        title: nextAuth.videoId,
        artist: 'StreamCast',
        positionSec: targetPos
      }, false, { fromParty: true, autoPlay: nextAuth.playing, forceOnline: true });
      return;
    }
    if (state.tv.active) {
      state.tv.watching = true;
      document.body.classList.add('tv-watching');
    }
    openVideo(nextAuth.videoId, '', { fromParty: true });
    return;
  }
  if (inAudio) {
    if (state.wp.switchingVideo || !musicState.currentState || !musicState.currentState.active) {
      state.wp.pendingSync = nextAuth;
      return;
    }
  } else if (!state.watchMediaReadyOnce || state.wp.switchingVideo || state.view !== 'watch') {
    state.wp.pendingSync = nextAuth;
    return;
  }

  const isExplicitForce = Boolean(nextAuth.force) && (
    nextAuth.reason === 'seek' || nextAuth.reason === 'seeked' || nextAuth.reason === 'video_change' ||
    nextAuth.reason === 'video_ready' || nextAuth.reason === 'resync' || nextAuth.reason === 'server_segment_jump' ||
    nextAuth.reason === 'auto_unstick' || nextAuth.reason === 'auto_catchup' || nextAuth.reason === 'post_join_catchup' ||
    nextAuth.reason === 'play' || nextAuth.reason === 'pause' || nextAuth.type === 'party_welcome'
  ) && (nextAuth.seq <= 0 || nextAuth.seq > state.wp.lastForceSeq || nextAuth.reason === 'resync' || nextAuth.reason === 'auto_unstick' || nextAuth.reason === 'auto_catchup' || nextAuth.reason === 'post_join_catchup' || nextAuth.type === 'party_welcome');

  if (!inAudio && !isExplicitForce && watchVid.readyState < 2) {
    state.wp.pendingSync = nextAuth;
    return;
  }

  const hostRate = Math.max(0.25, Math.min(4, nextAuth.playbackRate));
  const targetTime = wpComputeTargetTime(nextAuth);
  const curTime = inAudio ? (Number(musicState.currentState.currentTime) || 0) : (watchVid.currentTime || 0);
  const drift = targetTime - curTime;
  const absDrift = Math.abs(drift);
  wpUpdateDriftBadge(drift, nextAuth.trackingSource);

  state.wp.suppressSync = true;
  if (state.wp.suppressTimer) clearTimeout(state.wp.suppressTimer);
  if (state.wp.nudgeTimer) { clearTimeout(state.wp.nudgeTimer); state.wp.nudgeTimer = null; }
  try {
    const nowMs = Date.now();
    const cooldownOk = (nowMs - state.wp.lastHardSeekAt) >= 6000;
    const isAutoCatchup = nextAuth.reason === 'auto_catchup' || nextAuth.reason === 'post_join_catchup' || nextAuth.reason === 'auto_unstick';
    const forceSeekThreshold = isAutoCatchup ? 1.2 : 0.35;
    const mustHardSeek = isExplicitForce || !nextAuth.playing || (absDrift >= 2.50 && cooldownOk);
    if (mustHardSeek) {
      if (isExplicitForce && nextAuth.seq > state.wp.lastForceSeq) state.wp.lastForceSeq = nextAuth.seq;
      if (absDrift >= forceSeekThreshold || !nextAuth.playing) {
        if (inAudio) window.ScApp.audioSeek(targetTime);
        else watchVid.currentTime = targetTime;
        state.wp.lastHardSeekAt = nowMs;
        state.wp.smoothedDriftSec = 0;
      }
      wpSetSmoothPlaybackRate(hostRate, Math.abs((watchVid.playbackRate || 1) - hostRate) > 0.08);
    } else {
      wpRunContinuousDriftControl();
    }

    if (inAudio) {
      if (nextAuth.playing && !musicState.currentState.playing) {
        window.ScApp.audioSetPlaying(true);
      } else if (!nextAuth.playing && musicState.currentState.playing) {
        window.ScApp.audioSetPlaying(false);
      }
    } else if (nextAuth.playing && watchVid.paused) {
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
  let winHostStallTimer = null;
  watchVid.addEventListener('play', () => {
    if (!state.wp.roomId || state.wp.switchingVideo) return;
    if (!state.wp.isHost) return onGuestBlocked();
    wpEmitSync('play', true);
  });
  watchVid.addEventListener('playing', () => {
    if (winHostStallTimer) { clearTimeout(winHostStallTimer); winHostStallTimer = null; }
    if (!state.wp.roomId || state.wp.switchingVideo) return;
    if (state.wp.isHost) {
      wpEmitSync('playing', true);
    } else if (!state.wp.suppressSync) {
      state.wp.lastHardSeekAt = 0;
      wpRunContinuousDriftControl();
    }
  });
  watchVid.addEventListener('waiting', () => {
    if (!state.wp.roomId || !state.wp.isHost || state.wp.switchingVideo) return;
    if (winHostStallTimer) clearTimeout(winHostStallTimer);
    winHostStallTimer = setTimeout(() => {
      winHostStallTimer = null;
      if (state.wp.roomId && state.wp.isHost && !watchVid.paused && watchVid.readyState < 3) {
        wpEmitSync('buffering', false, { playing: false, currentTime: getWinPlaybackTime() });
      }
    }, 700);
  });
  watchVid.addEventListener('pause', () => {
    if (winHostStallTimer) { clearTimeout(winHostStallTimer); winHostStallTimer = null; }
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

function syncWatchPartyModalMount() {
  const modal = $('modal-watch-party');
  if (!modal) return;
  const host = document.fullscreenElement || document.body;
  if (modal.parentElement !== host) host.appendChild(modal);
}
document.addEventListener('fullscreenchange', () => syncWatchPartyModalMount());

async function openWatchPartyModal() {
  const modal = $('modal-watch-party');
  if (!modal) return;
  syncWatchPartyModalMount();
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
    $('wp-modal-create-box').style.display = (state.watchVideoId) ? 'block' : 'none';
    $('wp-join-input').value = '';
    modal.classList.add('open');
    setTimeout(() => $('wp-join-input').focus(), 40);
  }
  loadWpDevicesPicker($('wp-modal-devices-list'));
}

window.ScApp.onWpEvent(async (ev) => {
  if (!ev || !state.wp.roomId) return;
  if (ev.kind === 'open') {
    state.wp.connected = true;
    state.wp.smoothedDriftSec = 0;
    wpUpdateUi();
    wpSendPing();
    setTimeout(wpSendPing, 300);
    setTimeout(wpSendPing, 750);
    if (state.wp.pingTimer) clearInterval(state.wp.pingTimer);
    state.wp.pingTimer = setInterval(wpSendPing, 5000);
    wpStartDriftLoop();
    const dn = (state.user && (state.user.display_name || state.user.username))
      ? `${state.user.display_name || state.user.username} (Windows)` : 'Windows PC';
    const canonicalDevId = (window.ScApp.getDeviceId ? await window.ScApp.getDeviceId() : '') || winGetDeviceId();
    const inAudioJoin = isWpAudioModeActive();
    const joinVid = inAudioJoin ? state.audioVideoId : (state.watchVideoId || '');
    const joinAst = musicState.currentState;
    window.ScApp.wpSend({
      type: 'party_join',
      roomId: state.wp.roomId,
      clientId: wpGetClientId(),
      deviceId: canonicalDevId,
      playbackMode: inAudioJoin ? 'audio' : (state.watchIsDirectPlay ? 'direct' : 'video'),
      streamSid: (!inAudioJoin && !state.watchIsDirectPlay) ? (state.watchStreamSid || '') : '',
      hostToken: wpGetHostToken(state.wp.roomId),
      browsing: !joinVid,
      videoId: joinVid,
      displayName: dn,
      playing: joinVid ? (inAudioJoin ? Boolean(joinAst && joinAst.playing) : !watchVid.paused) : false,
      currentTime: joinVid ? (inAudioJoin ? (Number(joinAst && joinAst.currentTime) || 0) : getWinPlaybackTime()) : 0,
      playbackRate: inAudioJoin ? (Number(joinAst && joinAst.playbackRate) || 1) : (watchVid.playbackRate || 1)
    });
  } else if (ev.kind === 'close') {
    state.wp.connected = false;
    if (state.wp.pingTimer) { clearInterval(state.wp.pingTimer); state.wp.pingTimer = null; }
    if (state.wp.heartbeatTimer) { clearInterval(state.wp.heartbeatTimer); state.wp.heartbeatTimer = null; }
    if (state.wp.driftLoopTimer) { clearInterval(state.wp.driftLoopTimer); state.wp.driftLoopTimer = null; }
    wpUpdateUi();
  } else if (ev.kind === 'message' && ev.data) {
    const msg = ev.data;
    if (msg.type === 'party_pong') {
      const now = Date.now();
      const rtt = Math.max(0, now - (msg.clientTs || now));
      const sampleOffset = (msg.serverNowMs || now) - (now - rtt / 2);
      state.wp.offsetSamples.push({ rtt, offset: sampleOffset });
      if (state.wp.offsetSamples.length > 8) state.wp.offsetSamples.shift();
      const sorted = state.wp.offsetSamples.slice().sort((a, b) => a.rtt - b.rtt);
      const bestSlice = sorted.slice(0, Math.min(3, sorted.length));
      const offsets = bestSlice.map((s) => s.offset).sort((a, b) => a - b);
      if (offsets.length) {
        state.wp.serverOffsetMs = offsets[Math.floor(offsets.length / 2)];
        state.wp.rttMs = bestSlice[0].rtt;
      }
      if (!state.wp.isHost && state.wp.lastAuthState && Number.isFinite(Number(msg.anchorPosSec)) && Number(msg.anchorServerMs) > 0) {
        state.wp.lastAuthState.anchorPosSec = Number(msg.anchorPosSec);
        state.wp.lastAuthState.anchorServerMs = Number(msg.anchorServerMs);
        state.wp.lastAuthState.playing = Boolean(msg.playing);
        state.wp.lastAuthState.playbackRate = Number(msg.playbackRate) || 1;
        state.wp.lastAuthState.serverNowMs = Number(msg.serverNowMs) || (now + state.wp.serverOffsetMs);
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
      playWinNotifySound('join');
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
      const myName = (state.user && (state.user.display_name || state.user.username)) || '';
      if (!myName || msg.name !== myName) playWinNotifySound('chat');
    } else if (msg.type === 'error' && msg.message) {
      showToast(msg.message);
    }
  }
});

if ($('nav-watch-party')) $('nav-watch-party').onclick = () => openWatchPartyModal();
if ($('btn-watch-party')) $('btn-watch-party').onclick = () => openWatchPartyModal();
if ($('hud-party')) $('hud-party').onclick = (e) => { if (e) e.stopPropagation(); openWatchPartyModal(); };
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
if ($('btn-wp-refresh-devices')) $('btn-wp-refresh-devices').onclick = () => loadWpDevicesPicker($('wp-modal-devices-list'));

// ─── フレンド・オンライン端末プレゼンス・Watch Party 即時開始/招待承認 ───

let winActiveInvite = null;

function winShowWpInviteBanner(inv) {
  if (!inv || !inv.inviteId) return;
  winActiveInvite = inv;
  const box = $('win-wp-invite-banner');
  if (!box) return;
  if ($('win-wpi-text')) {
    $('win-wpi-text').innerHTML = `<strong>${esc(inv.fromName || 'フレンド')}</strong> さんから一緒に視聴する招待です<br><span style="color:#94a3b8;font-size:11.5px;">動画: ${esc(inv.videoTitle || '動画')}</span>`;
  }
  box.style.display = 'block';
}

function winHideWpInviteBanner(inviteId = '') {
  if (inviteId && winActiveInvite && winActiveInvite.inviteId !== inviteId) return;
  winActiveInvite = null;
  if ($('win-wp-invite-banner')) $('win-wp-invite-banner').style.display = 'none';
}

async function winRespondWpInvite(accept) {
  const inv = winActiveInvite;
  if (!inv) return;
  winHideWpInviteBanner(inv.inviteId);
  const r = await window.ScApp.api('POST', `/api/watch-party/invites/${encodeURIComponent(inv.inviteId)}/respond`, { accept: Boolean(accept) });
  if (accept && r && r.ok && r.data && r.data.roomId && r.data.videoId) {
    showToast(`${inv.fromName || 'フレンド'} さんの Watch Party に参加します`);
    await openVideo(r.data.videoId, r.data.videoTitle || '', { fromParty: true });
    await wpConnectRoom(r.data.roomId);
  } else if (!accept) {
    showToast('ウォッチパーティの招待を辞退しました');
  } else {
    showToast((r && r.data && r.data.error) || '参加できませんでした');
  }
}

if ($('btn-win-wpi-accept')) $('btn-win-wpi-accept').onclick = () => winRespondWpInvite(true);
if ($('btn-win-wpi-decline')) $('btn-win-wpi-decline').onclick = () => winRespondWpInvite(false);

async function winLaunchWpToTarget(payload) {
  const vid = state.watchVideoId || (state.home && state.home.recent && state.home.recent[0] && state.home.recent[0].id) || '';
  if (!vid) {
    showToast('先に再生する動画を開いてください');
    return;
  }
  const vTitle = (state.watchMeta && state.watchMeta.title) || $('watch-title')?.textContent || '動画';
  const myDevId = await window.ScApp.getDeviceId();
  const r = await window.ScApp.api('POST', '/api/watch-party/invite', {
    roomId: state.wp.roomId || '',
    videoId: vid,
    videoTitle: vTitle,
    fromDeviceId: myDevId,
    fromDeviceName: 'Windows アプリ',
    ...payload
  });
  if (!r || !r.ok || !r.data || !r.data.ok) {
    showToast((r && r.data && r.data.error) || '送信に失敗しました');
    return;
  }
  showToast(r.data.message || '送信しました');
  const targetRoomId = r.data.roomId;
  if (targetRoomId && state.wp.roomId !== targetRoomId) {
    if (state.watchVideoId !== vid) await openVideo(vid, vTitle, { fromParty: true });
    await wpConnectRoom(targetRoomId);
  }
  if ($('modal-watch-party')) $('modal-watch-party').classList.remove('open');
}

function platIconStr(p) {
  return p === 'windows' ? 'Windows' : (p === 'android_tv' ? 'TV' : (p === 'android' ? 'Android' : (p === 'ipad' ? 'iPad' : 'Web')));
}

async function loadWpDevicesPicker(container) {
  if (!container) return;
  if (!state.user) {
    container.innerHTML = '<div style="color:#94a3b8;">ログインが必要です</div>';
    return;
  }
  container.innerHTML = '<div style="color:#94a3b8;">読み込み中...</div>';
  const myDevId = await window.ScApp.getDeviceId();
  const roomQ = state.wp.roomId ? `&roomId=${encodeURIComponent(state.wp.roomId)}` : '';
  const r = await window.ScApp.api('GET', `/api/presence/devices?excludeDeviceId=${encodeURIComponent(myDevId)}${roomQ}`);
  if (!r || !r.ok || !r.data) {
    container.innerHTML = '<div style="color:#f87171;">取得に失敗しました</div>';
    return;
  }
  const own = r.data.ownDevices || [];
  const friends = [...(r.data.onlineFriends || []), ...(r.data.offlineFriends || [])];
  let html = '';
  if (own.length) {
    html += `<div style="font-size:11px;color:#38bdf8;font-weight:700;margin-bottom:5px;">自分の端末</div>`;
    html += own.map((dev) => {
      const joined = Boolean(dev.inParty);
      const rowStyle = joined
        ? 'background:rgba(14,165,233,0.16);border:1px solid rgba(56,189,248,0.55);'
        : 'background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.30);';
      return `
      <div class="presence-row own" style="${rowStyle}">
        <div style="min-width:0;">
          <div style="display:flex;align-items:center;gap:6px;color:#fff;font-weight:700;">
            <span style="width:8px;height:8px;border-radius:50%;background:${joined ? '#38bdf8' : '#10b981'};flex-shrink:0;"></span>
            <span>${esc(dev.deviceName)}</span>
          </div>
          <div style="font-size:11px;color:${joined ? '#7dd3fc' : '#6ee7b7'};">${platIconStr(dev.platform)} · ${joined ? (dev.isPartyHost ? '参加中 · ホスト' : '参加中') : 'オンライン'}</div>
        </div>
        ${joined
          ? `<span style="display:inline-flex;align-items:center;height:28px;padding:0 11px;border-radius:8px;background:rgba(14,165,233,0.25);border:1px solid rgba(56,189,248,0.55);color:#7dd3fc;font-size:11.5px;font-weight:800;">参加中</span>`
          : `<button type="button" class="win-wpp-own" data-dev="${esc(dev.deviceId)}" style="height:28px;padding:0 12px;border-radius:8px;border:0;background:#10b981;color:#050a14;font-weight:800;font-size:11.5px;cursor:pointer;">招待する</button>`
        }
      </div>`;
    }).join('');
  } else {
    html += `<div style="font-size:11.5px;color:#64748b;margin-bottom:8px;">オンラインの端末はありません</div>`;
  }
  html += `<div style="font-size:11px;color:#cbd5e1;font-weight:700;margin:8px 0 5px;">フレンド</div>`;
  if (friends.length) {
    html += friends.map((f) => {
      const joined = Boolean(f.inParty);
      const pending = Boolean(f.invitePending);
      const canInv = Boolean(f.canInvite && !joined && !pending);
      const rowStyle = joined
        ? 'background:rgba(14,165,233,0.16);border:1px solid rgba(56,189,248,0.55);'
        : (pending ? 'background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.40);' : (canInv ? 'background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.30);' : ''));
      const dotCol = joined ? '#38bdf8' : (f.online ? '#10b981' : '#475569');
      const subText = joined
        ? (f.isPartyHost ? '参加中 · ホスト' : '参加中')
        : (pending ? '招待送信済み' : `${f.online ? 'オンライン' : 'オフライン'}${!f.allowFriendWatchParty ? ' · 同時視聴オフ' : ''}`);
      let actHtml = '';
      if (joined) {
        actHtml = `<span style="display:inline-flex;align-items:center;height:28px;padding:0 11px;border-radius:8px;background:rgba(14,165,233,0.25);border:1px solid rgba(56,189,248,0.55);color:#7dd3fc;font-size:11.5px;font-weight:800;">参加中</span>`;
      } else if (pending) {
        actHtml = `<span style="display:inline-flex;align-items:center;height:28px;padding:0 11px;border-radius:8px;background:rgba(245,158,11,0.20);border:1px solid rgba(245,158,11,0.45);color:#fcd34d;font-size:11.5px;font-weight:800;">招待済み</span>`;
      } else if (canInv) {
        actHtml = `<button type="button" class="win-wpp-fr" data-uid="${f.userId}" style="height:28px;padding:0 12px;border-radius:8px;border:0;background:#10b981;color:#050a14;font-weight:800;font-size:11.5px;cursor:pointer;">招待する</button>`;
      } else {
        actHtml = `<button type="button" class="btn-ghost" disabled style="height:28px;padding:0 12px;font-size:11.5px;opacity:0.5;">${!f.allowFriendWatchParty ? 'オフ' : '不可'}</button>`;
      }
      return `
      <div class="presence-row" style="${rowStyle}">
        <div style="min-width:0;">
          <div style="display:flex;align-items:center;gap:6px;color:#fff;font-weight:700;">
            <span style="width:8px;height:8px;border-radius:50%;background:${dotCol};flex-shrink:0;"></span>
            <span>${esc(f.displayName)}</span>
          </div>
          <div style="font-size:11px;color:${joined ? '#7dd3fc' : (pending ? '#fcd34d' : '#94a3b8')};">${subText}</div>
        </div>
        ${actHtml}
      </div>`;
    }).join('');
  } else {
    html += `<div style="font-size:11.5px;color:#64748b;">フレンドはいません</div>`;
  }
  container.innerHTML = html;
  container.querySelectorAll('.win-wpp-own').forEach((b) => {
    b.onclick = () => winLaunchWpToTarget({ targetType: 'own_device', targetDeviceId: b.dataset.dev });
  });
  container.querySelectorAll('.win-wpp-fr').forEach((b) => {
    b.onclick = () => winLaunchWpToTarget({ targetType: 'friend', targetUserId: Number(b.dataset.uid) });
  });
}

async function refreshWinFriendsBadge() {
  if (!state.user) return;
  const r = await window.ScApp.api('GET', '/api/friends');
  if (!r || !r.ok || !r.data) return;
  const cnt = Array.isArray(r.data.incoming) ? r.data.incoming.length : 0;
  const badge = $('nav-friends-badge');
  if (badge) {
    badge.textContent = String(cnt);
    badge.style.display = cnt > 0 ? 'inline-flex' : 'none';
  }
}

async function loadFriendsView() {
  if (!state.user) {
    if ($('fr-friends-list')) $('fr-friends-list').innerHTML = '<div style="color:#f87171;">フレンド機能を利用するにはログインしてください</div>';
    return;
  }
  const myDevId = await window.ScApp.getDeviceId();
  const roomQ = state.wp.roomId ? `&roomId=${encodeURIComponent(state.wp.roomId)}` : '';
  const [fRes, pRes] = await Promise.all([
    window.ScApp.api('GET', '/api/friends'),
    window.ScApp.api('GET', `/api/presence/devices?excludeDeviceId=${encodeURIComponent(myDevId)}${roomQ}`)
  ]);
  const partyFriendMap = new Map();
  if (pRes && pRes.ok && pRes.data) {
    for (const f of [...(pRes.data.onlineFriends || []), ...(pRes.data.offlineFriends || [])]) {
      partyFriendMap.set(Number(f.userId), { inParty: Boolean(f.inParty), isPartyHost: Boolean(f.isPartyHost), invitePending: Boolean(f.invitePending) });
    }
    const own = pRes.data.ownDevices || [];
    $('fr-own-devices-list').innerHTML = own.length
      ? own.map((dev) => {
          const joined = Boolean(dev.inParty);
          const rowStyle = joined
            ? 'background:rgba(14,165,233,0.16);border:1px solid rgba(56,189,248,0.55);'
            : 'background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.30);';
          return `
          <div class="presence-row own" style="${rowStyle}">
            <div>
              <strong style="color:#fff;">${platIconStr(dev.platform)} ${esc(dev.deviceName)}</strong>
              <span style="font-size:11px;color:${joined ? '#7dd3fc' : '#10b981'};margin-left:6px;">● ${joined ? (dev.isPartyHost ? '参加中 · ホスト' : '参加中') : 'オンライン'}</span>
            </div>
            ${joined
              ? `<span style="display:inline-flex;align-items:center;height:30px;padding:0 12px;border-radius:8px;background:rgba(14,165,233,0.25);border:1px solid rgba(56,189,248,0.55);color:#7dd3fc;font-size:12px;font-weight:800;">参加中</span>`
              : `<button type="button" class="fr-own-launch" data-dev="${esc(dev.deviceId)}" style="height:30px;padding:0 14px;border-radius:8px;border:0;background:#10b981;color:#050a14;font-weight:800;font-size:12px;cursor:pointer;">招待する</button>`
            }
          </div>`;
        }).join('')
      : '<div style="color:#64748b;">オンラインの端末はありません</div>';
    $('fr-own-devices-list').querySelectorAll('.fr-own-launch').forEach((b) => {
      b.onclick = () => winLaunchWpToTarget({ targetType: 'own_device', targetDeviceId: b.dataset.dev });
    });
  }
  if (!fRes || !fRes.ok || !fRes.data) return;
  const d = fRes.data;
  if ($('fr-my-code')) $('fr-my-code').textContent = d.myFriendCode || '---';
  const s = d.settings || {};
  if ($('fr-set-wp')) $('fr-set-wp').checked = s.allow_friend_watch_party !== false;
  if ($('fr-set-online')) $('fr-set-online').checked = s.show_online_status !== false;
  if ($('fr-set-req')) $('fr-set-req').checked = s.allow_friend_requests !== false;

  const inc = d.incoming || [];
  if ($('nav-friends-badge')) {
    $('nav-friends-badge').textContent = String(inc.length);
    $('nav-friends-badge').style.display = inc.length > 0 ? 'inline-flex' : 'none';
  }
  if ($('fr-incoming-card')) $('fr-incoming-card').style.display = inc.length ? 'block' : 'none';
  if ($('fr-incoming-list')) {
    $('fr-incoming-list').innerHTML = inc.map((r) => `
      <div class="presence-row">
        <div><strong style="color:#fff;">${esc(r.displayName)}</strong> <span style="font-size:11px;color:#94a3b8;">@${esc(r.username)}</span></div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn-primary fr-acc" data-fid="${r.friendshipId}" style="height:28px;padding:0 12px;font-size:11.5px;">承認</button>
          <button type="button" class="btn-ghost fr-dec" data-fid="${r.friendshipId}" style="height:28px;padding:0 10px;font-size:11.5px;">辞退</button>
        </div>
      </div>`).join('');
    $('fr-incoming-list').querySelectorAll('.fr-acc').forEach((b) => {
      b.onclick = async () => { await window.ScApp.api('POST', `/api/friends/${b.dataset.fid}/accept`); loadFriendsView(); };
    });
    $('fr-incoming-list').querySelectorAll('.fr-dec').forEach((b) => {
      b.onclick = async () => { await window.ScApp.api('POST', `/api/friends/${b.dataset.fid}/decline`); loadFriendsView(); };
    });
  }

  const frs = d.friends || [];
  $('fr-friends-list').innerHTML = frs.length
    ? frs.map((f) => {
        const pst = partyFriendMap.get(Number(f.userId)) || { inParty: false, isPartyHost: false, invitePending: false };
        const joined = pst.inParty;
        const pending = pst.invitePending;
        const canInv = !joined && !pending && s.allow_friend_watch_party !== false && f.allowFriendWatchParty;
        const rowStyle = joined
          ? 'background:rgba(14,165,233,0.16);border:1px solid rgba(56,189,248,0.55);'
          : (pending ? 'background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.40);' : (canInv ? 'background:rgba(16,185,129,0.07);border:1px solid rgba(16,185,129,0.28);' : ''));
        let wpBtnHtml = '';
        if (joined) {
          wpBtnHtml = `<span style="display:inline-flex;align-items:center;height:28px;padding:0 11px;border-radius:8px;background:rgba(14,165,233,0.25);border:1px solid rgba(56,189,248,0.55);color:#7dd3fc;font-size:11.5px;font-weight:800;">参加中</span>`;
        } else if (pending) {
          wpBtnHtml = `<span style="display:inline-flex;align-items:center;height:28px;padding:0 11px;border-radius:8px;background:rgba(245,158,11,0.20);border:1px solid rgba(245,158,11,0.45);color:#fcd34d;font-size:11.5px;font-weight:800;">招待済み</span>`;
        } else if (canInv) {
          wpBtnHtml = `<button type="button" class="fr-inv-wp" data-uid="${f.userId}" style="height:28px;padding:0 12px;border-radius:8px;border:0;background:#10b981;color:#050a14;font-weight:800;font-size:11.5px;cursor:pointer;">招待する</button>`;
        } else {
          wpBtnHtml = `<button type="button" class="btn-ghost" disabled style="height:28px;padding:0 12px;font-size:11.5px;opacity:0.5;">${!f.allowFriendWatchParty ? 'オフ' : '不可'}</button>`;
        }
        return `
        <div class="presence-row" style="${rowStyle}">
          <div style="min-width:0;">
            <div style="display:flex;align-items:center;gap:7px;">
              <span style="width:8px;height:8px;border-radius:50%;background:${joined ? '#38bdf8' : (f.online ? '#10b981' : '#475569')};flex-shrink:0;"></span>
              <strong style="color:#fff;">${esc(f.displayName)}</strong>
              <span style="font-size:11px;color:#94a3b8;">@${esc(f.username)}</span>
            </div>
            <div style="font-size:11px;color:${joined ? '#7dd3fc' : '#94a3b8'};margin-top:2px;">
              ${joined ? (pst.isPartyHost ? '参加中 · ホスト' : '参加中') : (f.online ? (f.activity && f.activity.videoTitle ? `視聴中: ${esc(f.activity.videoTitle)}` : 'オンライン') : 'オフライン')}
              ${!joined && !f.allowFriendWatchParty ? ' · 同時視聴オフ' : ''}
            </div>
          </div>
          <div style="display:flex;gap:6px;">
            ${wpBtnHtml}
            <button type="button" class="btn-ghost fr-del" data-uid="${f.userId}" style="height:28px;padding:0 10px;font-size:11.5px;color:#f87171;">解除</button>
          </div>
        </div>`;
      }).join('')
    : '<div style="color:#64748b;">フレンドはいません</div>';
  $('fr-friends-list').querySelectorAll('.fr-inv-wp').forEach((b) => {
    b.onclick = () => winLaunchWpToTarget({ targetType: 'friend', targetUserId: Number(b.dataset.uid) });
  });
  $('fr-friends-list').querySelectorAll('.fr-del').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('このフレンドを解除しますか？')) return;
      await window.ScApp.api('DELETE', `/api/friends/${b.dataset.uid}`);
      loadFriendsView();
    };
  });
}

if ($('btn-friends-refresh')) $('btn-friends-refresh').onclick = () => loadFriendsView();
if ($('btn-fr-copy-code')) $('btn-fr-copy-code').onclick = () => {
  const c = $('fr-my-code')?.textContent || '';
  if (c && c !== '---') { window.ScApp.copyText(c); showToast('フレンドコードをコピーしました'); }
};
if ($('btn-fr-add-send')) $('btn-fr-add-send').onclick = async () => {
  const q = ($('fr-add-input')?.value || '').trim();
  if (!q) return;
  const r = await window.ScApp.api('POST', '/api/friends/request', { query: q });
  if ($('fr-add-status')) $('fr-add-status').textContent = (r && r.data && (r.data.message || r.data.error)) || '';
  if (r && r.ok) { $('fr-add-input').value = ''; loadFriendsView(); }
};
const saveWinFriendSettings = async () => {
  await window.ScApp.api('PUT', '/api/friends/settings', {
    allow_friend_watch_party: Boolean($('fr-set-wp')?.checked),
    show_online_status: Boolean($('fr-set-online')?.checked),
    allow_friend_requests: Boolean($('fr-set-req')?.checked)
  });
  showToast('フレンド・オンライン設定を保存しました');
};
if ($('fr-set-wp')) $('fr-set-wp').onchange = saveWinFriendSettings;
if ($('fr-set-online')) $('fr-set-online').onchange = saveWinFriendSettings;
if ($('fr-set-req')) $('fr-set-req').onchange = saveWinFriendSettings;

// ─── Windows 通知音エンジン (Web Audio API 合成チャイム) ───
let winNotifyCtx = null;
let winLastChatSoundAt = 0;

function playWinNotifySound(kind = 'invite', force = false) {
  if (!force && state.config && state.config.notifySound === false) return;
  const nowMs = Date.now();
  if (kind === 'chat') {
    if (nowMs - winLastChatSoundAt < 1500) return;
    winLastChatSoundAt = nowMs;
  }
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!winNotifyCtx) winNotifyCtx = new Ctx();
    if (winNotifyCtx.state === 'suspended') winNotifyCtx.resume().catch(() => {});
    const t0 = winNotifyCtx.currentTime + 0.015;
    const tone = (freq, off, dur, vol, type = 'sine') => {
      const osc = winNotifyCtx.createOscillator();
      const gain = winNotifyCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0 + off);
      gain.gain.setValueAtTime(0.0001, t0 + off);
      gain.gain.exponentialRampToValueAtTime(vol, t0 + off + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + off + dur);
      osc.connect(gain);
      gain.connect(winNotifyCtx.destination);
      osc.start(t0 + off);
      osc.stop(t0 + off + dur + 0.02);
    };
    if (kind === 'invite') {
      tone(523.25, 0.00, 0.24, 0.17, 'sine');
      tone(659.25, 0.09, 0.24, 0.16, 'sine');
      tone(783.99, 0.18, 0.26, 0.15, 'triangle');
      tone(1046.50, 0.27, 0.42, 0.18, 'sine');
    } else if (kind === 'join') {
      tone(659.25, 0.00, 0.20, 0.14, 'sine');
      tone(987.77, 0.10, 0.30, 0.15, 'sine');
    } else if (kind === 'friend') {
      tone(783.99, 0.00, 0.18, 0.14, 'sine');
      tone(1046.50, 0.11, 0.28, 0.15, 'sine');
    } else if (kind === 'subtle') {
      tone(587.33, 0.00, 0.14, 0.09, 'sine');
      tone(440.00, 0.09, 0.18, 0.08, 'sine');
    } else {
      tone(880.00, 0.00, 0.12, 0.09, 'sine');
    }
  } catch {}
}

if ($('btn-test-notify-sound')) {
  $('btn-test-notify-sound').onclick = () => playWinNotifySound('invite', true);
}

if (window.ScApp && window.ScApp.onPresenceEvent) {
  window.ScApp.onPresenceEvent(async (msg) => {
    if (!msg) return;
    if (msg.type === 'presence_ack') {
      if (Array.isArray(msg.pendingAutoJoins) && msg.pendingAutoJoins.length > 0) {
        const aj = msg.pendingAutoJoins[msg.pendingAutoJoins.length - 1];
        if (aj && aj.roomId && aj.videoId) {
          playWinNotifySound('join');
          showToast(`${aj.fromDeviceName || '別端末'} から Watch Party を開始します`);
          await openVideo(aj.videoId, aj.videoTitle || '', { fromParty: true });
          await wpConnectRoom(aj.roomId);
        }
      } else if (Array.isArray(msg.pendingInvites) && msg.pendingInvites.length > 0) {
        const inv = msg.pendingInvites[0];
        playWinNotifySound('invite');
        if (window.ScApp.notifyAlert) window.ScApp.notifyAlert({ title: 'Watch Party の招待', body: `${inv.fromName || 'フレンド'} さんから「${inv.videoTitle || '動画'}」の招待が届きました` });
        winShowWpInviteBanner(inv);
      }
    } else if (msg.type === 'wp_auto_join' && msg.roomId && msg.videoId) {
      if (state.wp.roomId === msg.roomId && state.watchVideoId === msg.videoId) return;
      playWinNotifySound('join');
      showToast(`${msg.fromDeviceName || '別端末'} から Watch Party を開始します`);
      await openVideo(msg.videoId, msg.videoTitle || '', { fromParty: true });
      await wpConnectRoom(msg.roomId);
    } else if (msg.type === 'wp_invite_received' && msg.invite) {
      playWinNotifySound('invite');
      if (window.ScApp.notifyAlert) window.ScApp.notifyAlert({ title: 'Watch Party の招待', body: `${msg.invite.fromName || 'フレンド'} さんから「${msg.invite.videoTitle || '動画'}」の招待が届きました` });
      winShowWpInviteBanner(msg.invite);
    } else if (msg.type === 'wp_invite_resolved') {
      winHideWpInviteBanner(msg.inviteId || '');
    } else if (msg.type === 'wp_invite_result') {
      playWinNotifySound(msg.accepted ? 'join' : 'subtle');
      showToast(msg.accepted
        ? `${msg.responderName || 'フレンド'} さんが Watch Party に参加しました！`
        : `${msg.responderName || 'フレンド'} さんが招待を辞退しました`);
    } else if (msg.type === 'friend_request_received') {
      playWinNotifySound('friend');
      if (window.ScApp.notifyAlert) window.ScApp.notifyAlert({ title: 'フレンド申請', body: `${msg.fromName || 'ユーザー'} さんからフレンド申請が届きました` });
      showToast(`${msg.fromName || 'ユーザー'} さんからフレンド申請が届きました`);
      refreshWinFriendsBadge();
    } else if (msg.type === 'friend_accepted') {
      playWinNotifySound('join');
      showToast(`${msg.byName || 'ユーザー'} さんとフレンドになりました！`);
      if (state.view === 'friends') loadFriendsView();
    }
  });
}

// ─── Windows レンダラー詳細エラー収集フック ───
(function bindWinRendererErrorHooks() {
  if (!window.ScApp || !window.ScApp.reportError) return;
  const ctx = () => ({
    view: state.view,
    videoId: state.watchVideoId || '',
    liveId: state.liveId || '',
    partyRoomId: (state.wp && state.wp.roomId) || '',
    videoTime: watchVid ? Number((watchVid.currentTime || 0).toFixed(2)) : 0,
    videoReadyState: watchVid ? watchVid.readyState : 0
  });
  window.addEventListener('error', (ev) => {
    if (ev && ev.target && ev.target !== window && (ev.target.tagName === 'VIDEO' || ev.target.tagName === 'AUDIO')) {
      const m = ev.target.error;
      window.ScApp.reportError({
        category: 'player_error',
        level: 'error',
        message: `WinVideoError(${m ? m.code : '?'}) ${m && m.message ? m.message : ''}`,
        url: ev.target.currentSrc || '',
        pageUrl: `windows:${state.view}`,
        context: ctx()
      });
      return;
    }
    window.ScApp.reportError({
      category: 'js_error',
      level: 'error',
      message: (ev && ev.message) || 'Renderer error',
      url: (ev && ev.filename) || '',
      pageUrl: `windows:${state.view}`,
      stack: (ev && ev.error && ev.error.stack) || `${ev && ev.filename}:${ev && ev.lineno}:${ev && ev.colno}`,
      context: ctx()
    });
  }, true);
  window.addEventListener('unhandledrejection', (ev) => {
    const r = ev && ev.reason;
    window.ScApp.reportError({
      category: 'unhandled_rejection',
      level: 'error',
      message: r && r.message ? r.message : String(r || 'Unhandled rejection'),
      pageUrl: `windows:${state.view}`,
      stack: r && r.stack ? r.stack : '',
      context: ctx()
    });
  });
})();

initApp().then(() => {
  if (state.user && window.ScApp && window.ScApp.presenceStart) {
    window.ScApp.presenceStart();
    refreshWinFriendsBadge();
  }
});
