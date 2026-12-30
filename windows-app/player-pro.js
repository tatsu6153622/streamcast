/* StreamCast Windows Pro Cinema Player & Frame-Synced Custom Subtitle Engine (v1.6.0) */
(() => {
  const SUB_STORAGE_KEY = 'sc_win_subtitle_style_v1';
  const DEFAULT_SUB_STYLE = {
    fontFamily: 'gothic',
    fontSize: 100,
    color: '#ffffff',
    edgeStyle: 'outline',
    bgColor: '#000000',
    bgOpacity: 0,
    bottomOffsetPct: 8,
    timingOffsetSec: 0
  };
  const FONT_MAP = {
    gothic: '"Yu Gothic UI", "Meiryo", "Segoe UI", sans-serif',
    rounded: '"BIZ UDPGothic", "Hiragino Maru Gothic ProN", "Yu Gothic UI", sans-serif',
    mincho: '"Yu Mincho", "MS PMincho", Georgia, serif',
    bold: '"Yu Gothic UI", "Segoe UI Black", sans-serif',
    mono: '"Consolas", "BIZ UDGothic", monospace'
  };
  const EDGE_MAP = {
    outline: '0 0 3px #000, -1.5px -1.5px 0 #000, 1.5px -1.5px 0 #000, -1.5px 1.5px 0 #000, 1.5px 1.5px 0 #000, 0 2px 6px rgba(0,0,0,0.9)',
    shadow: '0 2px 6px rgba(0,0,0,0.95), 0 0 3px rgba(0,0,0,0.85)',
    heavy: '0 0 4px #000, 0 3px 10px #000, 0 0 14px rgba(0,0,0,0.95)',
    none: 'none'
  };
  const PRESETS = {
    standard: { fontFamily: 'gothic', fontSize: 100, color: '#ffffff', edgeStyle: 'outline', bgColor: '#000000', bgOpacity: 0, bottomOffsetPct: 8 },
    cinema: { fontFamily: 'mincho', fontSize: 110, color: '#f8fafc', edgeStyle: 'shadow', bgColor: '#000000', bgOpacity: 0, bottomOffsetPct: 7 },
    yellow: { fontFamily: 'bold', fontSize: 115, color: '#fde047', edgeStyle: 'outline', bgColor: '#000000', bgOpacity: 0, bottomOffsetPct: 8 },
    large_box: { fontFamily: 'gothic', fontSize: 135, color: '#ffffff', edgeStyle: 'none', bgColor: '#000000', bgOpacity: 75, bottomOffsetPct: 8 }
  };

  const pro = {
    subStyle: { ...DEFAULT_SUB_STYLE },
    subTracks: [],       // [{ label, lang, filename, url, cues }]
    activeSubIdx: -1,
    activeCues: [],
    chapters: [],        // [{ title, start_sec, end_sec, kind }]
    specialChapters: [], // op / intro / ed / outro
    seekSpriteCues: [],  // [{ start, end, file, x, y, w, h }]
    seekSpriteImgUrl: '',
    seekSpriteNaturalW: 0,
    seekSpriteNaturalH: 0,
    seekSpriteReqId: 0,
    rafId: null,
    lastSubHtml: '',
    // Player Pro toggles
    dialogueBoost: 0,    // 0=OFF, 1=弱, 2=強
    audioCtx: null,
    audioSrc: null,
    audioFilters: null,
    sleepEndAt: 0,
    sleepEndOfVideo: false,
    sleepTimerLabel: 'OFF',
    repeatLoop: false,
    screenLocked: false,
    zoomFill: false,
    theaterMode: false,
    ambientMode: false,
    statsVisible: false,
    statsTimer: null,
    ambientTimer: null,
    ambientCanvas: null,
    // Next episode 5s countdown
    nextTimer: null,
    nextRemain: 0,
    // Settings popover active subview
    settingsView: 'main',
    // Long-press 2x
    holdTimer: null,
    holding2x: false,
    prevSpeedBeforeHold: 1.0
  };

  function hexToRgba(hex, pct) {
    const clean = String(hex || '#000000').replace('#', '');
    const r = parseInt(clean.slice(0, 2), 16) || 0;
    const g = parseInt(clean.slice(2, 4), 16) || 0;
    const b = parseInt(clean.slice(4, 6), 16) || 0;
    return `rgba(${r},${g},${b},${Math.max(0, Math.min(1, Number(pct) / 100))})`;
  }

  function parseVttTime(str) {
    const s = String(str || '').trim().replace(',', '.');
    const parts = s.split(':');
    if (parts.length === 3) return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
    if (parts.length === 2) return Number(parts[0]) * 60 + Number(parts[1]);
    return Number(s) || 0;
  }

  function parseVtt(rawText) {
    const text = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const blocks = text.split(/\n{2,}/);
    const cues = [];
    for (const blk of blocks) {
      const lines = blk.split('\n').map((l) => l.trim()).filter(Boolean);
      if (!lines.length) continue;
      const timeIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeIdx === -1) continue;
      const tm = lines[timeIdx].split('-->');
      const start = parseVttTime(tm[0]);
      const end = parseVttTime((tm[1] || '').trim().split(/\s+/)[0]);
      if (Number.isNaN(start) || Number.isNaN(end) || end <= start) continue;
      const body = lines.slice(timeIdx + 1)
        .join('\n')
        .replace(/<[^>]+>/g, '')
        .trim();
      if (body) cues.push({ start, end, text: body });
    }
    return cues;
  }

  // ─── Subtitle Style Load / Save / Sync ────────────────────────
  function loadLocalSubStyle() {
    try {
      const raw = localStorage.getItem(SUB_STORAGE_KEY);
      if (raw) pro.subStyle = { ...DEFAULT_SUB_STYLE, ...JSON.parse(raw) };
    } catch {}
    applySubStyleToOverlay();
  }

  async function syncSubStyleFromServer() {
    try {
      const r = await window.ScApp.api('GET', '/api/user/player-settings');
      if (r && r.ok && r.data && r.data.settings && r.data.settings.subtitleStyle) {
        pro.subStyle = { ...DEFAULT_SUB_STYLE, ...r.data.settings.subtitleStyle };
        localStorage.setItem(SUB_STORAGE_KEY, JSON.stringify(pro.subStyle));
        applySubStyleToOverlay();
      }
    } catch {}
  }

  let syncSaveTimer = null;
  function saveSubStyle() {
    try { localStorage.setItem(SUB_STORAGE_KEY, JSON.stringify(pro.subStyle)); } catch {}
    applySubStyleToOverlay();
    renderSubStyleModalValues();
    clearTimeout(syncSaveTimer);
    syncSaveTimer = setTimeout(() => {
      window.ScApp.api('PUT', '/api/user/player-settings', { settings: { subtitleStyle: pro.subStyle } }).catch(() => {});
    }, 350);
  }

  function computeWinVideoStageBox() {
    const stageEl = $('watch-stage');
    if (!stageEl) return { stageW: 960, stageH: 540 };
    const rect = stageEl.getBoundingClientRect();
    const cw = rect.width || 960;
    const ch = rect.height || 540;
    const vw = watchVid.videoWidth || 16;
    const vh = watchVid.videoHeight || 9;
    const aspect = (vw > 0 && vh > 0) ? (vw / vh) : (16 / 9);
    const cAspect = cw / Math.max(1, ch);
    if (cAspect > aspect + 0.002) {
      return { stageW: ch * aspect, stageH: ch };
    }
    if (cAspect < aspect - 0.002) {
      return { stageW: cw, stageH: cw / aspect };
    }
    return { stageW: cw, stageH: ch };
  }

  function applySubStyleToOverlay() {
    const s = pro.subStyle;
    const { stageW, stageH } = computeWinVideoStageBox();
    const applyTo = (el, isPreview) => {
      if (!el) return;
      // Web版・Android版と完全統一の比率 (実映像高さの 4.6% / 幅の 6.8% 上限)
      const basePx = isPreview
        ? 16
        : Math.max(10, Math.min(stageH * 0.046, stageW * 0.068));
      const px = Math.round(basePx * (Number(s.fontSize || 100) / 100) * 10) / 10;
      el.style.fontFamily = FONT_MAP[s.fontFamily] || FONT_MAP.gothic;
      el.style.fontWeight = s.fontFamily === 'bold' ? '800' : '600';
      el.style.fontSize = `${px}px`;
      el.style.color = s.color || '#ffffff';
      el.style.textShadow = EDGE_MAP[s.edgeStyle] ?? EDGE_MAP.outline;
      el.style.background = Number(s.bgOpacity) > 0 ? hexToRgba(s.bgColor || '#000000', s.bgOpacity) : 'transparent';
      el.style.padding = Number(s.bgOpacity) > 0 ? '0.16em 0.52em' : '0.06em 0.25em';
      el.style.borderRadius = Number(s.bgOpacity) > 0 ? '0.35em' : '0';
    };
    const ov = $('sc-sub-overlay');
    if (ov) {
      ov.style.bottom = `${Math.max(2, Math.min(86, Number(s.bottomOffsetPct ?? 8)))}%`;
      const span = ov.querySelector('.sc-sub-line');
      if (span) applyTo(span, false);
    }
    applyTo($('sub-style-preview-txt'), true);
  }
  if (typeof ResizeObserver === 'function' && $('watch-stage')) {
    try { new ResizeObserver(() => applySubStyleToOverlay()).observe($('watch-stage')); } catch {}
  }
  window.addEventListener('resize', () => applySubStyleToOverlay());
  document.addEventListener('fullscreenchange', () => setTimeout(applySubStyleToOverlay, 80));

  function renderSubStyleModalValues() {
    const s = pro.subStyle;
    if (!$('sub-size-slider')) return;
    $('sub-size-slider').value = String(s.fontSize || 100);
    $('sub-size-val').textContent = `${s.fontSize || 100}%`;
    $('sub-height-slider').value = String(s.bottomOffsetPct ?? 8);
    $('sub-height-val').textContent = `下 ${s.bottomOffsetPct ?? 8}%`;
    $('sub-bg-op-slider').value = String(s.bgOpacity ?? 0);
    $('sub-bg-op-val').textContent = s.bgOpacity > 0 ? `${s.bgOpacity}%` : '0% (なし)';
    const off = Number(s.timingOffsetSec || 0);
    $('sub-offset-val').textContent = `${off > 0 ? '+' : ''}${off.toFixed(1)}秒`;
    $('sub-color-picker').value = s.color || '#ffffff';
    document.querySelectorAll('[data-subfont]').forEach((b) => b.classList.toggle('active', b.dataset.subfont === s.fontFamily));
    document.querySelectorAll('[data-subedge]').forEach((b) => b.classList.toggle('active', b.dataset.subedge === s.edgeStyle));
    document.querySelectorAll('[data-subbg]').forEach((b) => b.classList.toggle('active', b.dataset.subbg === s.bgColor));
  }

  // ─── Frame-Synced Subtitle Loop ───────────────────────────────
  function startSubtitleRaf() {
    cancelAnimationFrame(pro.rafId);
    const loop = () => {
      if (state.view === 'watch') {
        renderCurrentSubtitleCue();
      }
      pro.rafId = requestAnimationFrame(loop);
    };
    pro.rafId = requestAnimationFrame(loop);
  }

  function renderCurrentSubtitleCue() {
    const ov = $('sc-sub-overlay');
    if (!ov) return;
    if (pro.activeSubIdx < 0 || !pro.activeCues.length) {
      if (pro.lastSubHtml !== '') { ov.innerHTML = ''; pro.lastSubHtml = ''; }
      return;
    }
    const t = (watchVid.currentTime || 0) + Number(pro.subStyle.timingOffsetSec || 0);
    const active = [];
    for (let i = 0; i < pro.activeCues.length; i++) {
      const c = pro.activeCues[i];
      if (t >= c.start && t <= c.end) active.push(c.text);
      else if (c.start > t + 0.5) break;
    }
    const nextText = active.join('\n');
    if (nextText === pro.lastSubHtml) return;
    pro.lastSubHtml = nextText;
    if (!nextText) {
      ov.innerHTML = '';
      return;
    }
    ov.innerHTML = `<span class="sc-sub-line">${esc(nextText).replace(/\n/g, '<br>')}</span>`;
    applySubStyleToOverlay();
  }

  async function selectSubtitleTrack(idx) {
    pro.activeSubIdx = idx;
    pro.activeCues = [];
    pro.lastSubHtml = '__reset__';
    if (idx >= 0 && pro.subTracks[idx]) {
      const tr = pro.subTracks[idx];
      if (!tr.cues) {
        try {
          const resp = await fetch(tr.url);
          if (resp.ok) tr.cues = parseVtt(await resp.text());
        } catch { tr.cues = []; }
      }
      pro.activeCues = tr.cues || [];
    }
    renderCurrentSubtitleCue();
    updateSettingsLabels();
    renderSettingsMenu();
    const ccBtn = $('hud-cc');
    if (ccBtn) ccBtn.classList.toggle('active', pro.activeSubIdx >= 0);
  }

  async function translateActiveSubtitle(targetLang) {
    const srcTrack = pro.subTracks[pro.activeSubIdx >= 0 ? pro.activeSubIdx : 0];
    if (!srcTrack || !srcTrack.filename) {
      showToast('翻訳元の字幕トラックがありません');
      return;
    }
    showToast(`字幕を翻訳中 (${targetLang})...`);
    const r = await window.ScApp.api('POST', `/api/videos/${encodeURIComponent(state.watchVideoId)}/subtitles/translate`, {
      sourceFile: srcTrack.filename,
      targetLang
    });
    if (!r || !r.ok || !r.data || !r.data.vtt) {
      showToast((r && r.data && r.data.error) || '字幕の自動翻訳に失敗しました');
      return;
    }
    const cues = parseVtt(r.data.vtt);
    const labelMap = { ja: '自動翻訳 (日本語)', en: '自動翻訳 (EN)', ko: '自動翻訳 (한국)', 'zh-CN': '自動翻訳 (中文)' };
    const newTrack = { label: labelMap[targetLang] || `翻訳 (${targetLang})`, lang: targetLang, filename: r.data.filename || '', url: '', cues };
    pro.subTracks.push(newTrack);
    await selectSubtitleTrack(pro.subTracks.length - 1);
    showToast(`${newTrack.label} を表示中`);
  }

  // ─── Dialogue Boost (Web Audio API 声くっきり) ────────────────
  function ensureAudioGraph() {
    if (pro.audioCtx) return true;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const src = ctx.createMediaElementSource(watchVid);
      const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 160;
      const peak = ctx.createBiquadFilter(); peak.type = 'peaking'; peak.frequency.value = 2800; peak.Q.value = 1.1; peak.gain.value = 0;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -24; comp.knee.value = 18; comp.ratio.value = 1;
      src.connect(hp); hp.connect(peak); peak.connect(comp); comp.connect(ctx.destination);
      pro.audioCtx = ctx; pro.audioSrc = src; pro.audioFilters = { hp, peak, comp };
      return true;
    } catch { return false; }
  }

  function setDialogueBoost(level) {
    pro.dialogueBoost = level % 3;
    if (pro.dialogueBoost > 0) {
      if (!ensureAudioGraph()) { showToast('音声強調を利用できません'); return; }
      if (pro.audioCtx.state === 'suspended') pro.audioCtx.resume().catch(() => {});
      pro.audioFilters.hp.frequency.value = pro.dialogueBoost === 2 ? 220 : 150;
      pro.audioFilters.peak.gain.value = pro.dialogueBoost === 2 ? 8.5 : 4.5;
      pro.audioFilters.comp.ratio.value = pro.dialogueBoost === 2 ? 5.5 : 3.0;
    } else if (pro.audioFilters) {
      pro.audioFilters.hp.frequency.value = 20;
      pro.audioFilters.peak.gain.value = 0;
      pro.audioFilters.comp.ratio.value = 1;
    }
    const labels = ['OFF', '弱', '強'];
    showToast(`声くっきり: ${labels[pro.dialogueBoost]}`);
    updateSettingsLabels();
    renderSettingsMenu();
  }

  // ─── Sleep Timer ──────────────────────────────────────────────
  function setSleepTimer(mode) {
    pro.sleepEndAt = 0;
    pro.sleepEndOfVideo = false;
    if (mode === 'off') {
      pro.sleepTimerLabel = 'OFF';
    } else if (mode === 'end') {
      pro.sleepEndOfVideo = true;
      pro.sleepTimerLabel = '動画終了時';
    } else {
      const mins = Number(mode) || 0;
      pro.sleepEndAt = Date.now() + mins * 60000;
      pro.sleepTimerLabel = `${mins}分`;
    }
    showToast(`スリープタイマー: ${pro.sleepTimerLabel}`);
    updateSettingsLabels();
    renderSettingsMenu();
  }

  // ─── Stats for Nerds ──────────────────────────────────────────
  function updateStatsBox() {
    const el = $('player-stats-box');
    if (!el || !pro.statsVisible) return;
    const hls = state.watchHls;
    const lv = (hls && hls.levels && hls.currentLevel >= 0) ? hls.levels[hls.currentLevel] : null;
    const resStr = watchVid.videoWidth ? `${watchVid.videoWidth}x${watchVid.videoHeight}` : '--';
    const bw = lv && lv.bitrate ? `${(lv.bitrate / 1000000).toFixed(2)} Mbps` : (hls && hls.bandwidthEstimate ? `${(hls.bandwidthEstimate / 1000000).toFixed(2)} Mbps` : '--');
    let bufSec = 0;
    if (watchVid.buffered && watchVid.buffered.length) {
      const cur = watchVid.currentTime || 0;
      for (let i = 0; i < watchVid.buffered.length; i++) {
        if (cur >= watchVid.buffered.start(i) && cur <= watchVid.buffered.end(i)) {
          bufSec = Math.max(0, watchVid.buffered.end(i) - cur);
          break;
        }
      }
    }
    const q = watchVid.getVideoPlaybackQuality ? watchVid.getVideoPlaybackQuality() : null;
    const dropped = q ? `${q.droppedVideoFrames} / ${q.totalVideoFrames}` : '--';
    el.innerHTML = `
      <div class="st-head"><strong>統計情報</strong><button id="btn-stats-close" class="st-close">×</button></div>
      <div><span>動画ID</span><b>${esc(state.watchVideoId)}</b></div>
      <div><span>解像度</span><b>${resStr}</b></div>
      <div><span>ビットレート</span><b>${bw}</b></div>
      <div><span>バッファ残量</span><b>${bufSec.toFixed(1)} 秒</b></div>
      <div><span>再生速度</span><b>${watchVid.playbackRate.toFixed(2)}x</b></div>
      <div><span>ドロップフレーム</span><b>${dropped}</b></div>
      <div><span>声くっきり</span><b>${['OFF', '弱', '強'][pro.dialogueBoost]}</b></div>
    `;
    const cb = $('btn-stats-close');
    if (cb) cb.onclick = () => toggleStats(false);
  }

  function toggleStats(force) {
    pro.statsVisible = typeof force === 'boolean' ? force : !pro.statsVisible;
    const el = $('player-stats-box');
    if (el) el.style.display = pro.statsVisible ? 'block' : 'none';
    clearInterval(pro.statsTimer);
    if (pro.statsVisible) {
      updateStatsBox();
      pro.statsTimer = setInterval(updateStatsBox, 900);
    }
  }

  // ─── Ambient Mode ─────────────────────────────────────────────
  function toggleAmbient(force) {
    pro.ambientMode = typeof force === 'boolean' ? force : !pro.ambientMode;
    document.body.classList.toggle('ambient-on', pro.ambientMode);
    clearInterval(pro.ambientTimer);
    const glow = $('player-ambient-glow');
    if (!pro.ambientMode) {
      if (glow) glow.style.opacity = '0';
      return;
    }
    if (!pro.ambientCanvas) {
      pro.ambientCanvas = document.createElement('canvas');
      pro.ambientCanvas.width = 24;
      pro.ambientCanvas.height = 14;
    }
    const ctx = pro.ambientCanvas.getContext('2d', { willReadFrequently: true });
    pro.ambientTimer = setInterval(() => {
      if (!pro.ambientMode || state.view !== 'watch' || watchVid.paused || !watchVid.videoWidth) return;
      try {
        ctx.drawImage(watchVid, 0, 0, 24, 14);
        const d = ctx.getImageData(0, 0, 24, 14).data;
        let r = 0, g = 0, b = 0, cnt = 0;
        for (let i = 0; i < d.length; i += 16) { r += d[i]; g += d[i + 1]; b += d[i + 2]; cnt++; }
        if (cnt && glow) {
          glow.style.background = `radial-gradient(ellipse at center, rgba(${Math.round(r / cnt)},${Math.round(g / cnt)},${Math.round(b / cnt)},0.55) 0%, transparent 72%)`;
          glow.style.opacity = '1';
        }
      } catch {}
    }, 900);
    updateSettingsLabels();
    renderSettingsMenu();
  }

  function parseSeekSpriteVtt(vttText) {
    const out = [];
    const lines = String(vttText || '').replace(/\r/g, '').split('\n');
    const tsToSec = (s) => {
      const p = String(s || '').trim().split(':').map(Number);
      if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
      if (p.length === 2) return p[0] * 60 + p[1];
      return 0;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      const tm = line.match(/^(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)/);
      if (!tm) continue;
      const start = tsToSec(tm[1]);
      const end = tsToSec(tm[2]);
      let body = '';
      for (let j = i + 1; j < lines.length; j++) {
        const l2 = lines[j].trim();
        if (!l2) { i = j; break; }
        if (!body) body = l2;
        if (j === lines.length - 1) i = j;
      }
      if (!body) continue;
      const [filePart, hashPart] = body.split('#');
      const xywh = (hashPart || '').match(/xywh=(\d+),(\d+),(\d+),(\d+)/i);
      if (!xywh) continue;
      out.push({
        start,
        end,
        file: (filePart || 'sprite.jpg').trim(),
        x: parseInt(xywh[1], 10),
        y: parseInt(xywh[2], 10),
        w: parseInt(xywh[3], 10),
        h: parseInt(xywh[4], 10)
      });
    }
    return out;
  }

  function findSeekSpriteCue(sec) {
    const list = pro.seekSpriteCues;
    if (!list || !list.length) return null;
    for (let i = 0; i < list.length; i++) {
      if (sec >= list[i].start && sec < list[i].end) return list[i];
    }
    if (sec < list[0].start) return list[0];
    return list[list.length - 1];
  }

  async function loadSeekSpritesForBundle(bundle) {
    const reqId = ++pro.seekSpriteReqId;
    pro.seekSpriteCues = [];
    pro.seekSpriteImgUrl = '';
    pro.seekSpriteNaturalW = 0;
    pro.seekSpriteNaturalH = 0;
    const rawVttUrl = bundle && bundle.playback && bundle.playback.seekSpriteVttUrl;
    if (!rawVttUrl) return;
    try {
      const proxiedVtt = await window.ScApp.proxyUrl(rawVttUrl);
      const resp = await fetch(proxiedVtt);
      if (!resp.ok || reqId !== pro.seekSpriteReqId) return;
      const cues = parseSeekSpriteVtt(await resp.text());
      if (!cues.length || reqId !== pro.seekSpriteReqId) return;
      const baseNoQuery = String(rawVttUrl).split('?')[0];
      const queryPart = String(rawVttUrl).includes('?') ? ('?' + String(rawVttUrl).split('?').slice(1).join('?')) : '';
      const dir = baseNoQuery.slice(0, baseNoQuery.lastIndexOf('/'));
      const ref = cues[0].file || 'sprite.jpg';
      const rawImgUrl = /^https?:\/\//i.test(ref) ? ref : `${dir}/${ref.replace(/^\/+/, '')}${queryPart}`;
      const proxiedImg = await window.ScApp.proxyUrl(rawImgUrl);
      if (reqId !== pro.seekSpriteReqId) return;
      pro.seekSpriteCues = cues;
      pro.seekSpriteImgUrl = proxiedImg;
      const preload = new Image();
      preload.onload = () => {
        if (reqId !== pro.seekSpriteReqId) return;
        pro.seekSpriteNaturalW = preload.naturalWidth || 0;
        pro.seekSpriteNaturalH = preload.naturalHeight || 0;
      };
      preload.src = proxiedImg;
    } catch {}
  }

  // ─── Chapters & Seekbar Preview ───────────────────────────────
  function parseChaptersFromDesc(description, durationSec = 0) {
    if (!description) return [];
    const lines = String(description).split(/\r?\n/);
    const raw = [];
    const timeRe = /(?:^|[\s\[\(（【・•\-])(\d{1,2}):([0-5]\d)(?::([0-5]\d))?(?=[\s\]\)）】\-–—:|：・]|$)/;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const m = trimmed.match(timeRe);
      if (!m) continue;
      const sec = m[3] !== undefined
        ? (parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10))
        : (parseInt(m[1], 10) * 60 + parseInt(m[2], 10));
      if (!Number.isFinite(sec) || sec < 0) continue;
      if (durationSec > 0 && sec >= durationSec - 1) continue;
      const tok = m[3] !== undefined ? `${m[1]}:${m[2]}:${m[3]}` : `${m[1]}:${m[2]}`;
      let title = trimmed
        .replace(new RegExp(`[\\[\\(（【]?${tok}[\\]\\)）】]?`), '')
        .replace(/^[\s\-–—:|：・•]+/, '')
        .replace(/[\s\-–—:|：・•]+$/, '')
        .trim();
      if (!title) title = `チャプター ${raw.length + 1}`;
      raw.push({ start_sec: sec, end_sec: 0, title: title.slice(0, 120), kind: 'chapter' });
    }
    raw.sort((a, b) => a.start_sec - b.start_sec);
    return raw.filter((c, i) => i === 0 || Math.abs(c.start_sec - raw[i - 1].start_sec) >= 2);
  }

  function mergeApiAndDescChapters(apiChapters, description, durationSec = 0) {
    const out = (Array.isArray(apiChapters) ? apiChapters : []).map((c) => ({
      start_sec: Number(c.start_sec) || 0,
      end_sec: Number(c.end_sec) || 0,
      title: c.title || (c.kind === 'op' ? 'オープニング' : c.kind === 'ed' ? 'エンディング' : 'チャプター'),
      kind: c.kind || 'chapter'
    }));
    for (const dc of parseChaptersFromDesc(description, durationSec)) {
      if (!out.some((x) => Math.abs(x.start_sec - dc.start_sec) < 2)) out.push(dc);
    }
    out.sort((a, b) => a.start_sec - b.start_sec);
    for (let i = 0; i < out.length; i++) {
      if (!out[i].end_sec || out[i].end_sec <= out[i].start_sec) {
        const nextS = i + 1 < out.length ? out[i + 1].start_sec : (Number(durationSec) || out[i].start_sec);
        out[i].end_sec = Math.max(out[i].start_sec, nextS);
      }
    }
    return out;
  }

  function openChaptersPopover() {
    const pop = $('player-settings-pop');
    if (!pop || !pro.chapters.length) return;
    pro.settingsView = 'chapters';
    pop.classList.add('open');
    renderSettingsMenu();
  }

  function isOpEdChapter(c) {
    if (!c) return false;
    const k = String(c.kind || '').trim().toLowerCase();
    if (['op', 'intro', 'ed', 'outro'].includes(k)) return true;
    const t = String(c.title || '').trim();
    if (!t) return false;
    if (/^(?:オープニング|エンディング|イントロ|アウトロ|主題歌|opテーマ|edテーマ|次回予告)(?:[\s・\-:：(（\[【].*)?$/i.test(t)) return true;
    if (/(?:オープニング|エンディング)(?:テーマ|曲|映像)?\s*(?:[\(（\[【]?(?:op|ed)[\)）\]】]?)?$/i.test(t)) return true;
    if (/^(?:[\(（\[【]?(?:op|ed|opening|ending|intro|outro)[\)）\]】]?)(?:[\s\-–—:：・]+(?:theme|song|credits?|sequence|title|オープニング|エンディング)?)?$/i.test(t)) return true;
    return false;
  }

  function renderChaptersUi(chapters) {
    const allSorted = Array.isArray(chapters) ? chapters.slice().sort((a, b) => Number(a.start_sec) - Number(b.start_sec)) : [];
    pro.specialChapters = allSorted.filter((c) => {
      if (!isOpEdChapter(c)) return false;
      const s = Number(c.start_sec) || 0;
      const e = Number(c.end_sec) || 0;
      return e > s + 5 && (e - s) <= 240;
    });
    // チャプター一覧・シークバーマーカー・HUDには OP / ED を表示しない（スキップボタン専用として扱う）
    pro.chapters = allSorted.filter((c) => !isOpEdChapter(c));

    const hudCh = $('hud-cur-chapter');
    if (hudCh) {
      hudCh.style.cursor = pro.chapters.length ? 'pointer' : 'default';
      hudCh.title = pro.chapters.length ? 'クリックしてチャプター一覧を開く' : '';
      hudCh.onclick = (e) => {
        if (!pro.chapters.length) return;
        e.stopPropagation();
        openChaptersPopover();
      };
    }

    const listEl = $('watch-chapters-bar');
    if (listEl) {
      if (!pro.chapters.length) {
        listEl.style.display = 'none';
        listEl.innerHTML = '';
      } else {
        listEl.style.display = 'flex';
        listEl.innerHTML = pro.chapters.map((c, idx) =>
          `<button class="ch-chip" data-cidx="${idx}" data-t="${Number(c.start_sec) || 0}"><span class="ch-t">${fmtDur(c.start_sec)}</span><span>${esc(c.title || (c.kind === 'op' ? 'オープニング' : c.kind === 'ed' ? 'エンディング' : 'チャプター'))}</span></button>`
        ).join('');
        listEl.querySelectorAll('.ch-chip').forEach((b) => {
          b.onclick = () => {
            if (window.scIsWpGuestLocked && window.scIsWpGuestLocked()) { showToast('同時視聴中: チャプター移動はホストのみ可能です'); return; }
            watchVid.currentTime = Number(b.dataset.t) || 0;
            if (watchVid.paused) watchVid.play().catch(() => {});
          };
        });
      }
    }
    renderChapterMarkersOnSeekbar();
  }

  function highlightActiveChapterChip(curSec) {
    const listEl = $('watch-chapters-bar');
    if (!listEl || !pro.chapters.length) return;
    let activeIdx = -1;
    for (let i = 0; i < pro.chapters.length; i++) {
      if (curSec >= (Number(pro.chapters[i].start_sec) || 0)) activeIdx = i;
    }
    listEl.querySelectorAll('.ch-chip').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.cidx) === activeIdx);
    });
  }

  function renderChapterMarkersOnSeekbar() {
    const wrap = $('hud-chapter-marks');
    const dur = watchVid.duration || (state.watchMeta && state.watchMeta.duration) || 0;
    if (!wrap || dur <= 0) return;
    wrap.innerHTML = pro.chapters
      .filter((c) => Number(c.start_sec) > 0 && Number(c.start_sec) < dur)
      .map((c) => `<span class="hud-ch-mark" style="left:${(Number(c.start_sec) / dur) * 100}%"></span>`)
      .join('');
  }

  function getChapterAtTime(sec) {
    let found = null;
    for (const c of pro.chapters) {
      if (sec >= (Number(c.start_sec) || 0)) found = c;
    }
    return found;
  }

  // ─── Next Episode 5s Countdown ────────────────────────────────
  function cancelNextCountdown() {
    clearInterval(pro.nextTimer);
    pro.nextTimer = null;
    const ov = $('next-ep-overlay');
    if (ov) ov.classList.remove('show');
  }

  function startNextCountdown(nextItem) {
    if (!nextItem || !nextItem.id) return;
    cancelNextCountdown();
    pro.nextRemain = 5;
    $('next-ep-title').textContent = nextItem.title || '次の動画';
    $('next-ep-thumb').src = nextItem.isOffline
      ? (nextItem.thumbnailUrl || '')
      : resolveImg(nextItem.id, nextItem.thumbnailUrl || nextItem.thumbnail);
    $('next-ep-count').textContent = String(pro.nextRemain);
    $('next-ep-overlay').classList.add('show');
    pro.nextTimer = setInterval(() => {
      pro.nextRemain--;
      $('next-ep-count').textContent = String(Math.max(0, pro.nextRemain));
      if (pro.nextRemain <= 0) {
        cancelNextCountdown();
        if (nextItem.isOffline) openOfflineVideo(nextItem.id);
        else if (state.tv.active && state.tv.watching) openTvFullscreenVideo(nextItem.id, nextItem.title);
        else openVideo(nextItem.id, nextItem.title);
      }
    }, 1000);
  }

  // ─── Integrated YouTube / Prime Video Gear Settings Popover ───
  function toggleSettingsPopover(force) {
    const pop = $('player-settings-pop');
    if (!pop) return;
    const open = typeof force === 'boolean' ? force : !pop.classList.contains('open');
    pop.classList.toggle('open', open);
    if (open) {
      pro.settingsView = 'main';
      renderSettingsMenu();
    }
  }

  function updateSettingsLabels() {
    const hls = state.watchHls;
    const curQ = state.watchIsDirectPlay
      ? 'ダイレクト'
      : ((hls && hls.currentLevel >= 0 && hls.levels[hls.currentLevel])
        ? `${hls.levels[hls.currentLevel].height}p` : '自動');
    const spd = watchVid.playbackRate || 1;
    const subName = pro.activeSubIdx >= 0 && pro.subTracks[pro.activeSubIdx] ? pro.subTracks[pro.activeSubIdx].label : 'OFF';
    const qBadge = $('hud-q-badge');
    if (qBadge) qBadge.textContent = curQ;
    const ccBtn = $('hud-cc');
    if (ccBtn) ccBtn.classList.toggle('active', pro.activeSubIdx >= 0);
    return { curQ, spd: spd === 1 ? '標準' : `${spd}x`, subName };
  }

  function renderSettingsMenu() {
    const pop = $('player-settings-pop');
    if (!pop) return;
    const { curQ, spd, subName } = updateSettingsLabels();
    const hls = state.watchHls;
    const audTracks = (hls && hls.audioTracks) || [];
    const curAudName = (audTracks.length > 0 && hls.audioTrack >= 0 && audTracks[hls.audioTrack])
      ? (audTracks[hls.audioTrack].name || audTracks[hls.audioTrack].lang || '標準') : '標準';

    if (pro.settingsView === 'main') {
      const modeLabel = state.watchIsDirectPlay ? 'ダイレクト' : 'HLS';
      pop.innerHTML = `
        ${pro.chapters.length ? `<button class="pset-row" data-ps="chapters"><span>チャプター</span><b>${pro.chapters.length}件 ›</b></button>` : ''}
        ${state.watchHasDirectSource ? `<button class="pset-row" data-pact="toggle-playmode"><span>再生方式</span><b style="color:${state.watchIsDirectPlay ? '#34d399' : '#38bdf8'};">${modeLabel} ⇄</b></button>` : ''}
        <button class="pset-row" data-ps="quality"><span>画質</span><b>${esc(curQ)} ›</b></button>
        <button class="pset-row" data-ps="speed"><span>再生速度</span><b>${esc(spd)} ›</b></button>
        <button class="pset-row" data-ps="subtitle"><span>字幕</span><b>${esc(subName)} ›</b></button>
        ${audTracks.length > 1 ? `<button class="pset-row" data-ps="audio"><span>音声トラック</span><b>${esc(curAudName)} ›</b></button>` : ''}
        <button class="pset-row" data-pact="dboost"><span>声くっきり</span><em class="${pro.dialogueBoost ? 'on' : ''}">${['OFF', '弱', '強'][pro.dialogueBoost]}</em></button>
        <button class="pset-row" data-ps="sleep"><span>スリープ</span><b>${esc(pro.sleepTimerLabel)} ›</b></button>
        <div class="pset-sep"></div>
        <div class="pset-grid">
          <button class="pset-chip ${state.config.autoSkipIntro ? 'on' : ''}" data-pact="autoskip">OP/ED自動スキップ</button>
          <button class="pset-chip ${pro.repeatLoop ? 'on' : ''}" data-pact="loop">リピート</button>
          <button class="pset-chip ${pro.zoomFill ? 'on' : ''}" data-pact="zoom">ズーム</button>
          <button class="pset-chip ${pro.ambientMode ? 'on' : ''}" data-pact="ambient">アンビエント</button>
          <button class="pset-chip" data-pact="lock">画面ロック</button>
          <button class="pset-chip ${pro.statsVisible ? 'on' : ''}" data-pact="stats">統計情報</button>
        </div>
      `;
    } else if (pro.settingsView === 'quality') {
      const levels = (hls && hls.levels) || [];
      const curLv = hls ? hls.currentLevel : -1;
      const isDirect = Boolean(state.watchIsDirectPlay);
      const hasDirect = Boolean(state.watchHasDirectSource);
      const fallbackHeights = Array.isArray(state.watchAvailableHeights) && state.watchAvailableHeights.length
        ? state.watchAvailableHeights
        : [1080, 720, 480, 360];
      const levelButtonsHtml = levels.length > 0
        ? levels.map((lv, i) => `<button class="pset-opt ${!isDirect && curLv === i ? 'on' : ''}" data-set-q="${i}" data-set-qh="${lv.height || 0}">${lv.height ? `${lv.height}p` : `Lv ${i}`}${lv.bitrate ? ` · ${(lv.bitrate / 1e6).toFixed(1)}Mbps` : ''}</button>`).reverse().join('')
        : fallbackHeights.map((h) => `<button class="pset-opt" data-set-q="-2" data-set-qh="${h}">${h}p</button>`).join('');
      pop.innerHTML = `
        <button class="pset-back" data-ps="main">‹ 画質</button>
        ${hasDirect ? `<button class="pset-opt ${isDirect ? 'on' : ''}" data-set-direct="1">ダイレクト再生 (無変換・即時)</button>` : ''}
        <button class="pset-opt ${!isDirect && curLv === -1 ? 'on' : ''}" data-set-q="-1" data-set-qh="-1">自動 (HLS)</button>
        ${levelButtonsHtml}
      `;
    } else if (pro.settingsView === 'speed') {
      const curS = watchVid.playbackRate || 1;
      pop.innerHTML = `
        <button class="pset-back" data-ps="main">‹ 再生速度</button>
        ${[0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0].map((v) =>
          `<button class="pset-opt ${Math.abs(curS - v) < 0.01 ? 'on' : ''}" data-set-spd="${v}">${v === 1 ? '1.0x (標準)' : `${v}x`}</button>`
        ).join('')}
      `;
    } else if (pro.settingsView === 'subtitle') {
      pop.innerHTML = `
        <button class="pset-back" data-ps="main">‹ 字幕</button>
        <button class="pset-opt ${pro.activeSubIdx === -1 ? 'on' : ''}" data-set-sub="-1">字幕 OFF</button>
        ${pro.subTracks.map((t, i) => `<button class="pset-opt ${pro.activeSubIdx === i ? 'on' : ''}" data-set-sub="${i}">${esc(t.label)}</button>`).join('')}
        ${pro.subTracks.length ? `
          <div class="pset-sep"></div>
          <div class="pset-subhdr">自動翻訳して表示</div>
          <div class="pset-tr-row">
            <button class="pset-chip" data-tr="ja">日本語</button>
            <button class="pset-chip" data-tr="en">EN</button>
            <button class="pset-chip" data-tr="ko">한국</button>
            <button class="pset-chip" data-tr="zh-CN">中文</button>
          </div>` : ''}
        <button class="pset-style-btn" data-pact="substyle">字幕の見た目・位置・ズレ設定</button>
      `;
    } else if (pro.settingsView === 'audio') {
      pop.innerHTML = `
        <button class="pset-back" data-ps="main">‹ 音声トラック</button>
        ${audTracks.map((t, i) => `<button class="pset-opt ${hls.audioTrack === i ? 'on' : ''}" data-set-aud="${i}">${esc(t.name || t.lang || `トラック ${i + 1}`)}</button>`).join('')}
      `;
    } else if (pro.settingsView === 'chapters') {
      const curSec = watchVid.currentTime || 0;
      let curIdx = -1;
      for (let i = 0; i < pro.chapters.length; i++) {
        if (curSec >= (Number(pro.chapters[i].start_sec) || 0)) curIdx = i;
      }
      pop.innerHTML = `
        <button class="pset-back" data-ps="main">‹ チャプター (${pro.chapters.length})</button>
        ${pro.chapters.map((c, i) => `
          <button class="pset-opt ${i === curIdx ? 'on' : ''}" data-jump-ch="${Number(c.start_sec) || 0}">
            <span style="font-family:Consolas,monospace;color:#38bdf8;margin-right:6px;">${fmtDur(c.start_sec)}</span>${esc(c.title || 'チャプター')}
          </button>
        `).join('')}
      `;
    } else if (pro.settingsView === 'sleep') {
      pop.innerHTML = `
        <button class="pset-back" data-ps="main">‹ スリープタイマー</button>
        ${[['off', 'OFF'], ['15', '15分後'], ['30', '30分後'], ['45', '45分後'], ['60', '60分後'], ['end', 'この動画の終了時']].map(([k, lbl]) =>
          `<button class="pset-opt ${pro.sleepTimerLabel === lbl || (k === 'off' && pro.sleepTimerLabel === 'OFF') ? 'on' : ''}" data-set-sleep="${k}">${lbl}</button>`
        ).join('')}
      `;
    }

    pop.querySelectorAll('[data-ps]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); pro.settingsView = b.dataset.ps; renderSettingsMenu(); }; });
    pop.querySelectorAll('[data-set-direct]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        if (window.scWinSwitchToDirectPlay) window.scWinSwitchToDirectPlay();
        updateSettingsLabels();
        toggleSettingsPopover(false);
      };
    });
    pop.querySelectorAll('[data-set-q]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const lvIdx = Number(b.dataset.setQ);
        const h = Number(b.dataset.setQh || -1);
        if (window.scWinSwitchToHlsQuality) {
          window.scWinSwitchToHlsQuality(h, lvIdx >= -1 ? lvIdx : null);
        } else if (state.watchHls && lvIdx >= -1) {
          state.watchHls.currentLevel = lvIdx;
        }
        updateSettingsLabels();
        toggleSettingsPopover(false);
      };
    });
    pop.querySelectorAll('[data-set-spd]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        if (window.scIsWpGuestLocked && window.scIsWpGuestLocked()) { showToast('同時視聴中: 再生速度はホストのみ変更できます'); toggleSettingsPopover(false); return; }
        watchVid.playbackRate = Number(b.dataset.setSpd);
        showToast(`再生速度 ${watchVid.playbackRate}x`);
        toggleSettingsPopover(false);
      };
    });
    pop.querySelectorAll('[data-set-sub]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); selectSubtitleTrack(Number(b.dataset.setSub)); toggleSettingsPopover(false); }; });
    pop.querySelectorAll('[data-set-aud]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); if (state.watchHls) state.watchHls.audioTrack = Number(b.dataset.setAud); toggleSettingsPopover(false); }; });
    pop.querySelectorAll('[data-set-sleep]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); setSleepTimer(b.dataset.setSleep); toggleSettingsPopover(false); }; });
    pop.querySelectorAll('[data-jump-ch]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        if (window.scIsWpGuestLocked && window.scIsWpGuestLocked()) { showToast('同時視聴中: チャプター移動はホストのみ可能です'); toggleSettingsPopover(false); return; }
        watchVid.currentTime = Number(b.dataset.jumpCh) || 0;
        if (watchVid.paused) watchVid.play().catch(() => {});
        toggleSettingsPopover(false);
      };
    });
    pop.querySelectorAll('[data-tr]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); toggleSettingsPopover(false); translateActiveSubtitle(b.dataset.tr); }; });
    pop.querySelectorAll('[data-pact]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const act = b.dataset.pact;
        if (act === 'toggle-playmode') {
          if (state.watchIsDirectPlay) {
            if (window.scWinSwitchToHlsQuality) window.scWinSwitchToHlsQuality(-1, -1);
          } else {
            if (window.scWinSwitchToDirectPlay) window.scWinSwitchToDirectPlay();
          }
          toggleSettingsPopover(false);
        } else if (act === 'dboost') setDialogueBoost(pro.dialogueBoost + 1);
        else if (act === 'autoskip') {
          state.config.autoSkipIntro = !state.config.autoSkipIntro;
          window.ScApp.saveConfig({ autoSkipIntro: state.config.autoSkipIntro });
          showToast(`OP/ED自動スキップ: ${state.config.autoSkipIntro ? 'ON' : 'OFF'}`);
          renderSettingsMenu();
        } else if (act === 'loop') {
          pro.repeatLoop = !pro.repeatLoop;
          watchVid.loop = pro.repeatLoop;
          showToast(`リピート再生: ${pro.repeatLoop ? 'ON' : 'OFF'}`);
          renderSettingsMenu();
        } else if (act === 'zoom') {
          pro.zoomFill = !pro.zoomFill;
          watchVid.style.objectFit = pro.zoomFill ? 'cover' : 'contain';
          showToast(pro.zoomFill ? 'ズーム表示 (画面いっぱい)' : '標準表示');
          renderSettingsMenu();
        } else if (act === 'ambient') {
          toggleAmbient();
        } else if (act === 'lock') {
          pro.screenLocked = true;
          watchStage.classList.add('locked');
          toggleSettingsPopover(false);
          showToast('画面をロックしました');
        } else if (act === 'stats') {
          toggleStats();
          toggleSettingsPopover(false);
        } else if (act === 'substyle') {
          toggleSettingsPopover(false);
          renderSubStyleModalValues();
          applySubStyleToOverlay();
          $('modal-sub-style').classList.add('open');
        }
      };
    });
  }

  // ─── Bind Player Pro Controls & Gestures ──────────────────────
  function initProPlayerBindings() {
    loadLocalSubStyle();
    startSubtitleRaf();

    $('hud-cc').onclick = (e) => {
      e.stopPropagation();
      if (!pro.subTracks.length) { showToast('この動画には字幕がありません'); return; }
      if (pro.activeSubIdx >= 0) selectSubtitleTrack(-1);
      else selectSubtitleTrack(0);
    };
    $('hud-gear').onclick = (e) => { e.stopPropagation(); toggleSettingsPopover(); };
    if ($('hud-q-badge')) {
      $('hud-q-badge').style.cursor = 'pointer';
      $('hud-q-badge').onclick = (e) => {
        e.stopPropagation();
        const pop = $('player-settings-pop');
        if (pop && pop.classList.contains('open') && pro.settingsView === 'quality') {
          toggleSettingsPopover(false);
        } else {
          toggleSettingsPopover(true);
          pro.settingsView = 'quality';
          renderSettingsMenu();
        }
      };
    }
    $('hud-theater').onclick = (e) => {
      e.stopPropagation();
      pro.theaterMode = !pro.theaterMode;
      document.body.classList.toggle('theater-mode', pro.theaterMode);
      $('hud-theater').classList.toggle('active', pro.theaterMode);
    };
    $('btn-unlock-screen').onclick = (e) => {
      e.stopPropagation();
      pro.screenLocked = false;
      watchStage.classList.remove('locked');
      showToast('画面ロックを解除しました');
    };
    $('btn-next-cancel').onclick = () => cancelNextCountdown();
    $('btn-next-now').onclick = () => {
      const nxt = state.watchNextCandidate;
      cancelNextCountdown();
      if (nxt && nxt.id) {
        if (nxt.isOffline) openOfflineVideo(nxt.id);
        else if (state.tv.active && state.tv.watching) openTvFullscreenVideo(nxt.id, nxt.title);
        else openVideo(nxt.id, nxt.title);
      }
    };

    // Seekbar hover time + sprite preview thumbnail + chapter tooltip
    const seekWrap = $('hud-seek-wrap');
    const tip = $('hud-seek-tip');
    const updateSeekTipAtClientX = (clientX) => {
      if (!watchVid.duration) return;
      const rect = seekWrap.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const sec = ratio * watchVid.duration;
      const ch = getChapterAtTime(sec);
      const cue = findSeekSpriteCue(sec);
      let spriteHtml = '';
      if (cue && pro.seekSpriteImgUrl) {
        const scaleX = 160 / Math.max(1, cue.w);
        const scaleY = 90 / Math.max(1, cue.h);
        const bgSize = (pro.seekSpriteNaturalW > 0 && pro.seekSpriteNaturalH > 0)
          ? `${pro.seekSpriteNaturalW}px ${pro.seekSpriteNaturalH}px`
          : 'auto';
        spriteHtml = `<div class="tip-sprite-wrap"><div class="tip-sprite-inner" style="width:${cue.w}px;height:${cue.h}px;background-image:url('${esc(pro.seekSpriteImgUrl)}');background-position:-${cue.x}px -${cue.y}px;background-size:${bgSize};transform:scale(${scaleX.toFixed(4)},${scaleY.toFixed(4)});"></div></div>`;
      }
      tip.innerHTML = `${spriteHtml}${ch ? `<div class="tip-ch">${esc(ch.title || '')}</div>` : ''}<div class="tip-tm">${fmtDur(sec)}</div>`;
      const halfW = spriteHtml ? 90 : 44;
      tip.style.left = `${Math.max(halfW, Math.min(rect.width - halfW, clientX - rect.left))}px`;
      tip.classList.add('show');
    };
    seekWrap.addEventListener('mousemove', (e) => updateSeekTipAtClientX(e.clientX));
    seekWrap.addEventListener('mousedown', (e) => updateSeekTipAtClientX(e.clientX));
    seekWrap.addEventListener('mouseleave', () => tip.classList.remove('show'));

    // Long-press 2.0x on video stage
    watchVid.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || pro.screenLocked) return;
      if (window.scIsWpGuestLocked && window.scIsWpGuestLocked()) return;
      pro.holding2x = false;
      pro.holdTimer = setTimeout(() => {
        pro.holding2x = true;
        pro.prevSpeedBeforeHold = watchVid.playbackRate || 1;
        watchVid.playbackRate = 2.0;
        $('hud-2x-pill').classList.add('show');
      }, 360);
    });
    const endHold2x = () => {
      clearTimeout(pro.holdTimer);
      if (pro.holding2x) {
        watchVid.playbackRate = pro.prevSpeedBeforeHold || 1;
        $('hud-2x-pill').classList.remove('show');
        setTimeout(() => { pro.holding2x = false; }, 50);
      }
    };
    watchVid.addEventListener('mouseup', endHold2x);
    watchVid.addEventListener('mouseleave', endHold2x);

    document.addEventListener('click', (e) => {
      const pop = $('player-settings-pop');
      if (pop && pop.classList.contains('open') && !pop.contains(e.target) && e.target.id !== 'hud-gear' && e.target.id !== 'hud-q-badge') {
        toggleSettingsPopover(false);
      }
    });

    // Subtitle Style Modal bindings
    $('btn-sub-style-close').onclick = () => $('modal-sub-style').classList.remove('open');
    $('btn-sub-style-reset').onclick = () => { pro.subStyle = { ...DEFAULT_SUB_STYLE }; saveSubStyle(); };
    document.querySelectorAll('[data-subpreset]').forEach((b) => {
      b.onclick = () => { pro.subStyle = { ...pro.subStyle, ...(PRESETS[b.dataset.subpreset] || PRESETS.standard) }; saveSubStyle(); };
    });
    document.querySelectorAll('[data-subfont]').forEach((b) => { b.onclick = () => { pro.subStyle.fontFamily = b.dataset.subfont; saveSubStyle(); }; });
    document.querySelectorAll('[data-subedge]').forEach((b) => { b.onclick = () => { pro.subStyle.edgeStyle = b.dataset.subedge; saveSubStyle(); }; });
    document.querySelectorAll('[data-subbg]').forEach((b) => { b.onclick = () => { pro.subStyle.bgColor = b.dataset.subbg; saveSubStyle(); }; });
    document.querySelectorAll('[data-subcolor]').forEach((b) => { b.onclick = () => { pro.subStyle.color = b.dataset.subcolor; saveSubStyle(); }; });
    $('sub-color-picker').oninput = (e) => { pro.subStyle.color = e.target.value; saveSubStyle(); };
    $('sub-size-slider').oninput = (e) => { pro.subStyle.fontSize = Number(e.target.value); saveSubStyle(); };
    $('sub-height-slider').oninput = (e) => { pro.subStyle.bottomOffsetPct = Number(e.target.value); saveSubStyle(); };
    $('sub-bg-op-slider').oninput = (e) => { pro.subStyle.bgOpacity = Number(e.target.value); saveSubStyle(); };
    document.querySelectorAll('[data-subnudge]').forEach((b) => {
      b.onclick = () => {
        const d = Number(b.dataset.subnudge);
        pro.subStyle.timingOffsetSec = d === 0 ? 0 : Math.round(((Number(pro.subStyle.timingOffsetSec) || 0) + d) * 10) / 10;
        saveSubStyle();
      };
    });
  }

  // Expose hooks for app.js
  window.ScPlayerPro = {
    init: initProPlayerBindings,
    syncFromServer: syncSubStyleFromServer,
    isHolding2x: () => pro.holding2x,
    isLocked: () => pro.screenLocked,
    cancelNextCountdown,
    toggleSettingsPopover,
    toggleSubtitleQuick: () => $('hud-cc') && $('hud-cc').click(),
    toggleTheater: () => $('hud-theater') && $('hud-theater').click(),
    toggleStats,
    onLoadedBundle: async (bundle, proxiedSubUrls) => {
      cancelNextCountdown();
      pro.subTracks = [];
      pro.activeSubIdx = -1;
      pro.activeCues = [];
      pro.lastSubHtml = '__reset__';
      const subs = (bundle && bundle.subtitles) || [];
      for (let i = 0; i < subs.length; i++) {
        const s = subs[i];
        pro.subTracks.push({
          label: s.label || s.lang || `字幕 ${i + 1}`,
          lang: s.lang || 'ja',
          filename: s.filename || (String(s.url || '').split('/').pop() || '').split('?')[0],
          url: proxiedSubUrls[i] || s.url,
          cues: null
        });
      }
      const mergedCh = mergeApiAndDescChapters(
        (bundle && bundle.chapters) || [],
        (bundle && bundle.video && bundle.video.description) || '',
        (bundle && bundle.video && Number(bundle.video.duration)) || 0
      );
      renderChaptersUi(mergedCh);
      loadSeekSpritesForBundle(bundle).catch(() => {});
      if (pro.subTracks.length > 0 && state.config.defaultSubtitles !== false) {
        await selectSubtitleTrack(0);
      } else {
        await selectSubtitleTrack(-1);
      }
      updateSettingsLabels();
    },
    onLoadedOfflineSubs: async (subs) => {
      cancelNextCountdown();
      pro.seekSpriteCues = [];
      pro.seekSpriteImgUrl = '';
      pro.seekSpriteNaturalW = 0;
      pro.seekSpriteNaturalH = 0;
      pro.subTracks = (subs || []).map((s, i) => ({ label: s.filename || `字幕 ${i + 1}`, lang: 'ja', filename: s.filename || '', url: s.url, cues: null }));
      renderChaptersUi([]);
      if (pro.subTracks.length > 0 && state.config.defaultSubtitles !== false) await selectSubtitleTrack(0);
      else await selectSubtitleTrack(-1);
    },
    addAndSelectSubtitle: async (track) => {
      if (!track || !track.url) return;
      const fn = String(track.filename || '');
      const existingIdx = pro.subTracks.findIndex((t) => t.filename && t.filename === fn);
      if (existingIdx >= 0) {
        pro.subTracks[existingIdx] = { ...pro.subTracks[existingIdx], ...track, cues: null };
        await selectSubtitleTrack(existingIdx);
      } else {
        pro.subTracks.push({
          label: track.label || fn || '日本語 (AI翻訳)',
          lang: track.lang || 'ja',
          filename: fn,
          url: track.url,
          cues: null
        });
        await selectSubtitleTrack(pro.subTracks.length - 1);
      }
      updateSettingsLabels();
    },
    onTick1s: (curSec) => {
      // Sleep timer check
      if (pro.sleepEndAt > 0 && Date.now() >= pro.sleepEndAt) {
        pro.sleepEndAt = 0;
        pro.sleepTimerLabel = 'OFF';
        watchVid.pause();
        showToast('スリープタイマーにより再生を一時停止しました');
      }
      // Active chapter label on HUD + active chip highlight
      const chEl = $('hud-cur-chapter');
      if (chEl) {
        const ch = getChapterAtTime(curSec);
        chEl.textContent = ch && ch.title ? `· ${ch.title}` : '';
      }
      highlightActiveChapterChip(curSec);
      // OP / ED special chapter skip (Watch Party ゲスト時は非表示＆自動スキップ禁止)
      const guestLocked = Boolean(window.scIsWpGuestLocked && window.scIsWpGuestLocked());
      let hit = !guestLocked && pro.specialChapters.find((c) => curSec >= Number(c.start_sec) && curSec < Number(c.end_sec) - 1.0);
      if (!hit && !guestLocked && state.watchOpRange && state.watchOpRange[1] > state.watchOpRange[0] + 5) {
        if (curSec >= state.watchOpRange[0] && curSec < state.watchOpRange[1] - 1.0) {
          hit = { kind: 'op', start_sec: state.watchOpRange[0], end_sec: state.watchOpRange[1] };
        }
      }
      const btn = $('btn-op-skip');
      if (hit && btn) {
        const isEd = ['ed', 'outro'].includes(String(hit.kind || '').toLowerCase()) || /エンディング|アウトロ|\bed\b|ending/i.test(String(hit.title || ''));
        btn.textContent = isEd ? 'EDをスキップ' : 'OPをスキップ';
        btn.dataset.skipTo = String(Number(hit.end_sec) || 0);
        if (state.config.autoSkipIntro) {
          const dur = Number(watchVid.duration) || 0;
          const endT = Number(hit.end_sec) || curSec;
          watchVid.currentTime = dur > 1 ? Math.min(dur - 0.5, endT + 0.35) : (endT + 0.35);
          btn.classList.remove('show');
        } else {
          btn.classList.add('show');
        }
      } else if (btn) {
        btn.classList.remove('show');
      }
      renderChapterMarkersOnSeekbar();
    },
    onVideoEnded: () => {
      if (pro.sleepEndOfVideo) {
        pro.sleepEndOfVideo = false;
        pro.sleepTimerLabel = 'OFF';
        showToast('スリープタイマーにより再生を停止しました');
        return;
      }
      if (window.scIsWpGuestLocked && window.scIsWpGuestLocked()) return;
      if (pro.repeatLoop) {
        watchVid.currentTime = 0;
        watchVid.play().catch(() => {});
        return;
      }
      if (state.config.autoPlayNext !== false && state.watchNextCandidate) {
        startNextCountdown(state.watchNextCandidate);
      }
    },
    refreshQualityUi: () => {
      updateSettingsLabels();
      const pop = $('player-settings-pop');
      if (pop && pop.classList.contains('open')) renderSettingsMenu();
    }
  };
})();
