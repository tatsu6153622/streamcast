/**
 * StreamCast Audiophile DSP Engine (10-Band EQ + Spatial Audio + Crossfeed + Dynamics + Codec Quality)
 * Shared across Web Watch/Music Mode and Windows Desktop App.
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'sc_audio_dsp_v1';
  const EQ_BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const EQ_LABELS = ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];

  const EQ_PRESETS = {
    flat:     { label: 'フラット',       gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], spatial: 'off',       bass: 0,  clarity: 0,  width: 100, night: false },
    hires:    { label: 'ハイレゾ原音',   gains: [1, 1.5, 0.5, 0, 0, 0.5, 1, 2, 2.5, 3], spatial: 'studio', bass: 10, clarity: 20, width: 112, night: false },
    vocal:    { label: 'クリアボーカル', gains: [-2, -1, 0, 1.5, 3, 4, 3.5, 2, 1, 0.5], spatial: 'off',    bass: 0,  clarity: 35, width: 105, night: false },
    bass:     { label: 'ディープベース', gains: [5.5, 5, 3.5, 1.5, 0, 0, 0.5, 1.5, 2, 1.5], spatial: 'headphone', bass: 55, clarity: 10, width: 115, night: false },
    cinema:   { label: 'シネマ空間',     gains: [3.5, 3, 1.5, 0, 0.5, 1.5, 2.5, 2, 2.5, 3], spatial: 'cinema', bass: 35, clarity: 25, width: 135, night: false },
    live:     { label: 'ライブステージ', gains: [2.5, 2, 1, -0.5, 0.5, 1.5, 2.5, 3, 3.5, 2.5], spatial: 'hall', bass: 20, clarity: 20, width: 140, night: false },
    night:    { label: 'ナイトモード',   gains: [-3.5, -2.5, 0, 1.5, 2.5, 3, 2, 0.5, -1, -2], spatial: 'off', bass: 0,  clarity: 20, width: 95,  night: true }
  };

  const SPATIAL_MODES = [
    { id: 'off',       label: 'オフ',             desc: '原音のままステレオ出力' },
    { id: 'headphone', label: 'ヘッドホン空間',   desc: '自然な立体定位とクロスフィード' },
    { id: 'cinema',    label: 'シネマ',           desc: '映画館のような広がりと奥行き' },
    { id: 'hall',      label: 'ホール',           desc: '豊かな残響のライブ音場' },
    { id: 'studio',    label: 'スタジオ',         desc: 'タイトな定位のモニター空間' }
  ];

  const QUALITY_OPTIONS = [
    { id: 'auto',      label: '自動',             sub: '回線と端末に最適化' },
    { id: 'atmos',     label: 'Dolby Atmos',      sub: 'E-AC-3 空間オーディオ優先' },
    { id: 'lossless',  label: 'ロスレス FLAC',    sub: '最大 24bit / 96kHz' },
    { id: 'opus_hi',   label: '高音質 Opus',      sub: '256kbps 透明感重視' },
    { id: 'aac_hi',    label: '高音質 AAC',       sub: '320kbps 高ビットレート' },
    { id: 'standard',  label: '標準',             sub: 'AAC 192kbps バランス' },
    { id: 'saver',     label: '低速回線・節約',   sub: 'Opus 96kbps 明瞭・省通信' }
  ];

  const DEFAULT_CONFIG = {
    enabled: true,
    preset: 'flat',
    preampDb: 0,
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    bassBoost: 0,       // 0..100
    clarity: 0,         // 0..100
    spatialMode: 'off', // off | headphone | cinema | hall | studio
    spatialMix: 38,     // 0..100
    stereoWidth: 100,   // 0..160
    crossfeed: false,
    nightMode: false,
    stableVolume: false,
    audioQuality: 'auto',
    audioQualityWifi: 'auto',
    audioQualityCellular: 'saver',
    audioDownloadQuality: 'opus_hi'
  };

  const chains = new WeakMap();
  const activeChainSet = new Set();
  const listeners = new Set();
  let config = loadConfig();
  let modalEl = null;
  let modalContext = { onQualityChange: null, audioMeta: null, audioTiers: [] };
  let serverSyncAdapter = null;
  let serverPushTimer = null;

  function clamp(v, min, max) {
    const n = Number(v);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function sanitizeConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const bands = Array.isArray(src.bands) && src.bands.length === EQ_BANDS.length
      ? src.bands.map(v => clamp(v, -12, 12))
      : DEFAULT_CONFIG.bands.slice();
    const spatialMode = SPATIAL_MODES.some(m => m.id === src.spatialMode) ? src.spatialMode : 'off';
    const audioQuality = QUALITY_OPTIONS.some(q => q.id === src.audioQuality) ? src.audioQuality : 'auto';
    const audioQualityWifi = QUALITY_OPTIONS.some(q => q.id === src.audioQualityWifi) ? src.audioQualityWifi : audioQuality;
    const audioQualityCellular = QUALITY_OPTIONS.some(q => q.id === src.audioQualityCellular) ? src.audioQualityCellular : 'saver';
    const audioDownloadQuality = QUALITY_OPTIONS.some(q => q.id === src.audioDownloadQuality) ? src.audioDownloadQuality : 'opus_hi';
    return {
      enabled: src.enabled !== false,
      preset: typeof src.preset === 'string' ? src.preset : 'custom',
      preampDb: clamp(src.preampDb ?? 0, -12, 12),
      bands,
      bassBoost: clamp(src.bassBoost ?? 0, 0, 100),
      clarity: clamp(src.clarity ?? 0, 0, 100),
      spatialMode,
      spatialMix: clamp(src.spatialMix ?? 38, 0, 100),
      stereoWidth: clamp(src.stereoWidth ?? 100, 0, 160),
      crossfeed: Boolean(src.crossfeed),
      nightMode: Boolean(src.nightMode),
      stableVolume: Boolean(src.stableVolume),
      audioQuality,
      audioQualityWifi,
      audioQualityCellular,
      audioDownloadQuality
    };
  }

  function loadConfig() {
    try {
      const raw = global.localStorage && global.localStorage.getItem(STORAGE_KEY);
      if (raw) return sanitizeConfig(JSON.parse(raw));
    } catch (e) {}
    return sanitizeConfig(DEFAULT_CONFIG);
  }

  function scheduleServerPush() {
    if (!serverSyncAdapter || typeof serverSyncAdapter.saveSettings !== 'function') return;
    if (serverPushTimer) clearTimeout(serverPushTimer);
    serverPushTimer = setTimeout(() => {
      serverPushTimer = null;
      const snap = getConfig();
      try { serverSyncAdapter.saveSettings(snap); } catch (e) {}
    }, 550);
  }

  function configureServerSync(adapter) {
    serverSyncAdapter = adapter || null;
  }

  async function syncFromServer() {
    if (!serverSyncAdapter || typeof serverSyncAdapter.getSettings !== 'function') return getConfig();
    try {
      const remote = await serverSyncAdapter.getSettings();
      if (remote && typeof remote === 'object') {
        return saveConfig(remote, { emit: true, persist: true, syncServer: false });
      }
    } catch (e) {}
    return getConfig();
  }

  function saveConfig(next, { emit = true, persist = true, syncServer = true } = {}) {
    const patch = next && typeof next === 'object' ? { ...next } : {};
    if (patch.audioQuality && !patch.audioQualityWifi) patch.audioQualityWifi = patch.audioQuality;
    config = sanitizeConfig({ ...config, ...patch });
    if (persist) {
      try { global.localStorage && global.localStorage.setItem(STORAGE_KEY, JSON.stringify(config)); } catch (e) {}
    }
    applyToAllChains();
    if (emit) {
      listeners.forEach(fn => { try { fn(getConfig()); } catch (e) {} });
    }
    if (syncServer) scheduleServerPush();
    return getConfig();
  }

  function getConfig() {
    return { ...config, bands: config.bands.slice() };
  }

  function detectClientCapabilities() {
    const a = typeof document !== 'undefined' ? document.createElement('audio') : null;
    const can = (t) => Boolean(a && typeof a.canPlayType === 'function' && a.canPlayType(t) !== '');
    return {
      atmos: can('audio/mp4; codecs="ec-3"') || can('audio/mp4; codecs="ac-3"'),
      flac: can('audio/flac') || can('audio/ogg; codecs="flac"'),
      alac: can('audio/mp4; codecs="alac"'),
      opus: can('audio/webm; codecs="opus"') || can('audio/ogg; codecs="opus"'),
      aac: can('audio/mp4; codecs="mp4a.40.2"')
    };
  }

  function pickCompatibleTier(tiers, prefOverride) {
    if (!Array.isArray(tiers) || !tiers.length) return null;
    const caps = detectClientCapabilities();
    const pref = String(prefOverride || config.audioQuality || 'auto').toLowerCase();
    const supported = (t) => {
      if (!t) return false;
      if (t.codec === 'eac3') return caps.atmos;
      if (t.codec === 'flac') return caps.flac;
      if (t.codec === 'alac') return caps.alac;
      if (t.codec === 'opus') return caps.opus;
      return true;
    };
    const byId = (id) => tiers.find(t => t.id === id) || null;
    const tryOrder = (ids) => {
      for (const id of ids) {
        const hit = byId(id);
        if (hit && supported(hit)) return hit;
      }
      return byId('standard') || tiers[0];
    };
    if (pref === 'atmos') return tryOrder(['atmos', 'lossless', 'aac_hi', 'opus_hi', 'standard']);
    if (pref === 'lossless') return tryOrder(['lossless', 'alac', 'aac_hi', 'opus_hi', 'standard']);
    if (pref === 'opus_hi') return tryOrder(['opus_hi', 'aac_hi', 'standard']);
    if (pref === 'aac_hi') return tryOrder(['aac_hi', 'standard']);
    if (pref === 'saver') return tryOrder(['saver_aac', 'saver', 'standard']);
    if (pref === 'standard') return tryOrder(['standard', 'aac_hi']);
    // auto: 音声HLS分割配信・即時開始対応の標準/Atmosを優先
    return tryOrder(['atmos', 'standard', 'aac_hi', 'opus_hi']);
  }

  function pickTierStreamUrl(tier, opts = {}) {
    if (!tier) return '';
    const preferHls = opts.preferHls !== false;
    if (preferHls && tier.hlsSupported && tier.hlsUrl) return tier.hlsUrl;
    return tier.url || '';
  }

  function buildImpulseResponse(ctx, mode) {
    const sr = ctx.sampleRate || 48000;
    const specs = {
      headphone: { sec: 0.22, decay: 5.5, preDelayMs: 6,  early: 0.55, diffuse: 0.22 },
      studio:    { sec: 0.30, decay: 4.8, preDelayMs: 8,  early: 0.65, diffuse: 0.28 },
      cinema:    { sec: 0.72, decay: 3.1, preDelayMs: 14, early: 0.75, diffuse: 0.45 },
      hall:      { sec: 1.35, decay: 2.3, preDelayMs: 22, early: 0.60, diffuse: 0.58 }
    };
    const sp = specs[mode] || specs.headphone;
    const len = Math.max(256, Math.floor(sr * sp.sec));
    const buf = ctx.createBuffer(2, len, sr);
    const L = buf.getChannelData(0);
    const R = buf.getChannelData(1);

    // Deterministic pseudo-random for silky binaural diffuse field
    let seed = mode === 'hall' ? 1337 : mode === 'cinema' ? 7331 : 4242;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed / 1073741823.5) - 1.0;
    };

    const pre = Math.floor((sp.preDelayMs / 1000) * sr);
    // Early reflections (asymmetric L/R for natural spatial width)
    const reflections = [
      [0.007, 0.42, 0.18], [0.013, 0.16, 0.38], [0.019, 0.31, 0.24],
      [0.027, 0.20, 0.29], [0.036, 0.22, 0.17], [0.048, 0.14, 0.20]
    ];
    for (const [tSec, gL, gR] of reflections) {
      const idx = Math.floor(tSec * sr);
      if (idx < len) {
        L[idx] += gL * sp.early;
        R[idx] += gR * sp.early;
      }
    }
    let lpL = 0;
    let lpR = 0;
    for (let i = pre; i < len; i++) {
      const t = (i - pre) / (len - pre);
      const env = Math.pow(1 - t, sp.decay) * sp.diffuse;
      // Gentle high-frequency damping over time (natural air absorption)
      const damp = 0.35 + 0.55 * (1 - t);
      lpL = lpL + damp * (rand() - lpL);
      lpR = lpR + damp * (rand() - lpR);
      L[i] += lpL * env;
      R[i] += lpR * env;
    }
    return buf;
  }

  function attach(mediaEl) {
    if (!mediaEl || typeof global.AudioContext === 'undefined' && typeof global.webkitAudioContext === 'undefined') {
      return null;
    }
    if (chains.has(mediaEl)) {
      const existing = chains.get(mediaEl);
      applyChain(existing);
      return existing;
    }
    try {
      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      const ctx = new AudioCtx();
      const source = ctx.createMediaElementSource(mediaEl);

      const preamp = ctx.createGain();
      const eqFilters = EQ_BANDS.map((freq, idx) => {
        const f = ctx.createBiquadFilter();
        f.type = idx === 0 ? 'lowshelf' : (idx === EQ_BANDS.length - 1 ? 'highshelf' : 'peaking');
        f.frequency.value = freq;
        f.Q.value = 1.15;
        f.gain.value = 0;
        return f;
      });

      const bassFilter = ctx.createBiquadFilter();
      bassFilter.type = 'lowshelf';
      bassFilter.frequency.value = 78;
      bassFilter.gain.value = 0;

      const clarityPresence = ctx.createBiquadFilter();
      clarityPresence.type = 'peaking';
      clarityPresence.frequency.value = 3200;
      clarityPresence.Q.value = 0.9;
      clarityPresence.gain.value = 0;

      const clarityAir = ctx.createBiquadFilter();
      clarityAir.type = 'highshelf';
      clarityAir.frequency.value = 10500;
      clarityAir.gain.value = 0;

      // Mid-Side Stereo Width + Crossfeed matrix
      const splitter = ctx.createChannelSplitter(2);
      const merger = ctx.createChannelMerger(2);
      const directLL = ctx.createGain();
      const directRR = ctx.createGain();
      const crossLR = ctx.createGain();
      const crossRL = ctx.createGain();
      const cfFilterL = ctx.createBiquadFilter();
      cfFilterL.type = 'lowpass';
      cfFilterL.frequency.value = 720;
      const cfFilterR = ctx.createBiquadFilter();
      cfFilterR.type = 'lowpass';
      cfFilterR.frequency.value = 720;
      const cfDelayL = ctx.createDelay(0.01);
      cfDelayL.delayTime.value = 0.00028;
      const cfDelayR = ctx.createDelay(0.01);
      cfDelayR.delayTime.value = 0.00028;
      const cfGainL = ctx.createGain();
      const cfGainR = ctx.createGain();

      // Spatial Convolver wet/dry bus
      const dryGain = ctx.createGain();
      const wetGain = ctx.createGain();
      const convolver = ctx.createConvolver();
      convolver.normalize = true;
      const sumBus = ctx.createGain();

      // Dynamics / Soft Limiter
      const compressor = ctx.createDynamicsCompressor();
      const makeupGain = ctx.createGain();

      // Wire chain
      let cursor = source;
      cursor.connect(preamp);
      cursor = preamp;
      for (const f of eqFilters) {
        cursor.connect(f);
        cursor = f;
      }
      cursor.connect(bassFilter);
      bassFilter.connect(clarityPresence);
      clarityPresence.connect(clarityAir);
      clarityAir.connect(splitter);

      // Stereo Width & Crossfeed
      splitter.connect(directLL, 0);
      splitter.connect(directRR, 1);
      splitter.connect(crossLR, 0);
      splitter.connect(crossRL, 1);
      directLL.connect(merger, 0, 0);
      directRR.connect(merger, 0, 1);
      crossLR.connect(merger, 0, 1);
      crossRL.connect(merger, 0, 0);

      // Headphone crossfeed path
      splitter.connect(cfFilterL, 0);
      cfFilterL.connect(cfDelayL);
      cfDelayL.connect(cfGainL);
      cfGainL.connect(merger, 0, 1);

      splitter.connect(cfFilterR, 1);
      cfFilterR.connect(cfDelayR);
      cfDelayR.connect(cfGainR);
      cfGainR.connect(merger, 0, 0);

      // Dry / Spatial Wet
      merger.connect(dryGain);
      dryGain.connect(sumBus);
      merger.connect(convolver);
      convolver.connect(wetGain);
      wetGain.connect(sumBus);

      sumBus.connect(compressor);
      compressor.connect(makeupGain);
      makeupGain.connect(ctx.destination);

      const chain = {
        mediaEl, ctx, source, preamp, eqFilters, bassFilter, clarityPresence, clarityAir,
        directLL, directRR, crossLR, crossRL, cfGainL, cfGainR,
        dryGain, wetGain, convolver, compressor, makeupGain,
        lastSpatialMode: ''
      };
      chains.set(mediaEl, chain);
      activeChainSet.add(chain);

      const resumeCtx = () => {
        if (ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
      };
      mediaEl.addEventListener('play', resumeCtx);
      mediaEl.addEventListener('playing', resumeCtx);
      applyChain(chain);
      return chain;
    } catch (e) {
      return null;
    }
  }

  function dbToLinear(db) {
    return Math.pow(10, db / 20);
  }

  function applyChain(chain) {
    if (!chain || !chain.ctx) return;
    const now = chain.ctx.currentTime;
    const enabled = config.enabled;

    if (!enabled) {
      chain.preamp.gain.setTargetAtTime(1.0, now, 0.02);
      chain.eqFilters.forEach(f => f.gain.setTargetAtTime(0, now, 0.02));
      chain.bassFilter.gain.setTargetAtTime(0, now, 0.02);
      chain.clarityPresence.gain.setTargetAtTime(0, now, 0.02);
      chain.clarityAir.gain.setTargetAtTime(0, now, 0.02);
      chain.directLL.gain.setTargetAtTime(1, now, 0.02);
      chain.directRR.gain.setTargetAtTime(1, now, 0.02);
      chain.crossLR.gain.setTargetAtTime(0, now, 0.02);
      chain.crossRL.gain.setTargetAtTime(0, now, 0.02);
      chain.cfGainL.gain.setTargetAtTime(0, now, 0.02);
      chain.cfGainR.gain.setTargetAtTime(0, now, 0.02);
      chain.dryGain.gain.setTargetAtTime(1, now, 0.02);
      chain.wetGain.gain.setTargetAtTime(0, now, 0.02);
      chain.compressor.threshold.setTargetAtTime(-1.5, now, 0.02);
      chain.compressor.ratio.setTargetAtTime(2, now, 0.02);
      chain.makeupGain.gain.setTargetAtTime(1, now, 0.02);
      return;
    }

    // Auto-headroom attenuation when bands are boosted to avoid distortion
    const maxBoost = Math.max(0, ...config.bands, (config.bassBoost / 100) * 6, (config.clarity / 100) * 3.5);
    const autoHeadroomDb = maxBoost > 2 ? -Math.min(6, (maxBoost - 2) * 0.45) : 0;
    chain.preamp.gain.setTargetAtTime(dbToLinear(config.preampDb + autoHeadroomDb), now, 0.02);

    for (let i = 0; i < chain.eqFilters.length; i++) {
      chain.eqFilters[i].gain.setTargetAtTime(config.bands[i] || 0, now, 0.02);
    }

    chain.bassFilter.gain.setTargetAtTime((config.bassBoost / 100) * 7.5, now, 0.02);
    chain.clarityPresence.gain.setTargetAtTime((config.clarity / 100) * 3.8, now, 0.02);
    chain.clarityAir.gain.setTargetAtTime((config.clarity / 100) * 4.5, now, 0.02);

    // Stereo Width (0=mono, 100=normal, 160=wide)
    const w = clamp(config.stereoWidth, 0, 160) / 100;
    const directG = 0.5 * (1 + w);
    const crossG = 0.5 * (1 - w);
    chain.directLL.gain.setTargetAtTime(directG, now, 0.02);
    chain.directRR.gain.setTargetAtTime(directG, now, 0.02);
    chain.crossLR.gain.setTargetAtTime(crossG, now, 0.02);
    chain.crossRL.gain.setTargetAtTime(crossG, now, 0.02);

    // Crossfeed (enabled explicitly or gently in headphone spatial mode)
    const cfAmt = config.crossfeed ? 0.24 : (config.spatialMode === 'headphone' ? 0.14 : 0);
    chain.cfGainL.gain.setTargetAtTime(cfAmt, now, 0.02);
    chain.cfGainR.gain.setTargetAtTime(cfAmt, now, 0.02);

    // Spatial Convolver
    const spMode = config.spatialMode || 'off';
    if (spMode === 'off') {
      chain.dryGain.gain.setTargetAtTime(1.0, now, 0.03);
      chain.wetGain.gain.setTargetAtTime(0.0, now, 0.03);
    } else {
      if (chain.lastSpatialMode !== spMode) {
        try { chain.convolver.buffer = buildImpulseResponse(chain.ctx, spMode); } catch (e) {}
        chain.lastSpatialMode = spMode;
      }
      const mix = clamp(config.spatialMix, 0, 100) / 100;
      const wetScale = spMode === 'hall' ? 0.52 : spMode === 'cinema' ? 0.45 : spMode === 'studio' ? 0.34 : 0.32;
      chain.dryGain.gain.setTargetAtTime(1.0 - mix * 0.22, now, 0.03);
      chain.wetGain.gain.setTargetAtTime(mix * wetScale, now, 0.03);
    }

    // Dynamics / Night Mode / Stable Volume (一定音量) / Soft Limiter
    if (config.nightMode) {
      chain.compressor.threshold.setTargetAtTime(-24, now, 0.03);
      chain.compressor.knee.setTargetAtTime(18, now, 0.03);
      chain.compressor.ratio.setTargetAtTime(4.5, now, 0.03);
      chain.compressor.attack.setTargetAtTime(0.008, now, 0.03);
      chain.compressor.release.setTargetAtTime(0.22, now, 0.03);
      chain.makeupGain.gain.setTargetAtTime(dbToLinear(4.5), now, 0.03);
    } else if (config.stableVolume) {
      // YouTube Stable Volume / Spotify Loudness Normalization 相当の自然な音量均一化
      chain.compressor.threshold.setTargetAtTime(-18, now, 0.03);
      chain.compressor.knee.setTargetAtTime(24, now, 0.03);
      chain.compressor.ratio.setTargetAtTime(3.0, now, 0.03);
      chain.compressor.attack.setTargetAtTime(0.015, now, 0.03);
      chain.compressor.release.setTargetAtTime(0.30, now, 0.03);
      chain.makeupGain.gain.setTargetAtTime(dbToLinear(3.0), now, 0.03);
    } else {
      chain.compressor.threshold.setTargetAtTime(-1.2, now, 0.03);
      chain.compressor.knee.setTargetAtTime(6, now, 0.03);
      chain.compressor.ratio.setTargetAtTime(3.0, now, 0.03);
      chain.compressor.attack.setTargetAtTime(0.003, now, 0.03);
      chain.compressor.release.setTargetAtTime(0.12, now, 0.03);
      chain.makeupGain.gain.setTargetAtTime(1.0, now, 0.03);
    }
  }

  function applyToAllChains() {
    activeChainSet.forEach(c => {
      if (!c.mediaEl) {
        activeChainSet.delete(c);
        return;
      }
      applyChain(c);
    });
  }

  function applyPreset(presetKey) {
    const p = EQ_PRESETS[presetKey];
    if (!p) return getConfig();
    return saveConfig({
      enabled: true,
      preset: presetKey,
      bands: p.gains.slice(),
      spatialMode: p.spatial,
      bassBoost: p.bass,
      clarity: p.clarity,
      stereoWidth: p.width,
      nightMode: p.night
    });
  }

  function subscribe(fn) {
    if (typeof fn === 'function') listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function ensureStyles() {
    if (typeof document === 'undefined' || document.getElementById('sc-audio-dsp-style')) return;
    const style = document.createElement('style');
    style.id = 'sc-audio-dsp-style';
    style.textContent = `
      .sc-dsp-backdrop { position: fixed; inset: 0; z-index: 99980; background: rgba(4, 8, 18, 0.78); backdrop-filter: blur(10px); display: flex; align-items: center; justify-content: center; padding: 16px; }
      .sc-dsp-modal { width: 100%; max-width: 720px; max-height: 90vh; overflow-y: auto; background: #0d1526; border: 1px solid rgba(148,163,184,0.18); border-radius: 18px; color: #f1f5f9; box-shadow: 0 24px 64px rgba(0,0,0,0.65); font-family: "Yu Gothic UI", "Segoe UI", system-ui, sans-serif; }
      .sc-dsp-head { display: flex; align-items: center; justify-content: space-between; padding: 16px 20px; border-bottom: 1px solid rgba(148,163,184,0.12); }
      .sc-dsp-title { font-size: 16px; font-weight: 700; display: flex; align-items: center; gap: 10px; }
      .sc-dsp-badge { font-size: 11px; font-weight: 700; padding: 3px 9px; border-radius: 999px; background: rgba(56,189,248,0.16); color: #38bdf8; border: 1px solid rgba(56,189,248,0.35); }
      .sc-dsp-body { padding: 18px 20px; display: flex; flex-direction: column; gap: 18px; }
      .sc-dsp-sec { background: rgba(15, 23, 42, 0.72); border: 1px solid rgba(148,163,184,0.12); border-radius: 14px; padding: 14px 16px; }
      .sc-dsp-sec-title { font-size: 12px; font-weight: 700; color: #94a3b8; margin-bottom: 10px; display: flex; align-items: center; justify-content: space-between; }
      .sc-dsp-chips { display: flex; flex-wrap: wrap; gap: 8px; }
      .sc-dsp-chip { border: 1px solid rgba(148,163,184,0.22); background: rgba(30,41,59,0.65); color: #e2e8f0; border-radius: 10px; padding: 7px 11px; font-size: 12px; font-weight: 600; cursor: pointer; text-align: left; transition: all .15s; }
      .sc-dsp-chip:hover { border-color: #38bdf8; }
      .sc-dsp-chip.active { background: rgba(14,165,233,0.22); border-color: #38bdf8; color: #fff; }
      .sc-dsp-chip small { display: block; font-size: 10px; font-weight: 400; color: #94a3b8; margin-top: 2px; }
      .sc-dsp-eq-grid { display: grid; grid-template-columns: repeat(10, 1fr); gap: 6px; padding: 8px 0 2px; align-items: end; }
      .sc-dsp-eq-col { display: flex; flex-direction: column; align-items: center; gap: 6px; }
      .sc-dsp-eq-val { font-size: 10px; color: #38bdf8; font-variant-numeric: tabular-nums; min-height: 14px; }
      .sc-dsp-eq-slider { writing-mode: vertical-lr; direction: rtl; appearance: slider-vertical; width: 24px; height: 124px; accent-color: #0ea5e9; cursor: pointer; }
      .sc-dsp-eq-lbl { font-size: 10px; color: #94a3b8; }
      .sc-dsp-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
      @media (max-width: 600px) { .sc-dsp-row { grid-template-columns: 1fr; } .sc-dsp-eq-grid { gap: 2px; } }
      .sc-dsp-slider-box { display: flex; flex-direction: column; gap: 4px; }
      .sc-dsp-slider-top { display: flex; justify-content: space-between; font-size: 12px; color: #cbd5e1; }
      .sc-dsp-slider-box input[type=range] { width: 100%; accent-color: #0ea5e9; cursor: pointer; }
      .sc-dsp-toggles { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 6px; }
      .sc-dsp-toggle { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: #e2e8f0; cursor: pointer; }
      .sc-dsp-btn { border: 1px solid rgba(148,163,184,0.22); background: rgba(30,41,59,0.85); color: #f8fafc; border-radius: 9px; padding: 6px 12px; font-size: 12px; font-weight: 600; cursor: pointer; }
      .sc-dsp-btn:hover { border-color: #38bdf8; }
      .sc-dsp-btn.primary { background: #0ea5e9; border-color: #0ea5e9; color: #04101d; }
    `;
    document.head.appendChild(style);
  }

  function renderModalContent() {
    if (!modalEl) return;
    const cfg = getConfig();
    const meta = modalContext.audioMeta;
    const caps = detectClientCapabilities();
    let specText = 'ステレオ 48kHz';
    if (meta) {
      const parts = [];
      if (meta.displayCodec) parts.push(meta.displayCodec);
      if (meta.channels) parts.push(meta.channels >= 6 ? `${meta.channels === 8 ? '7.1' : '5.1'}ch` : (meta.channels === 1 ? 'モノラル' : '2.0ch'));
      if (meta.sampleRate) parts.push(`${(meta.sampleRate / 1000).toFixed(meta.sampleRate % 1000 ? 1 : 0)}kHz`);
      if (meta.bitDepth && meta.bitDepth >= 24) parts.push(`${meta.bitDepth}bit`);
      if (parts.length) specText = parts.join(' · ');
    }

    const qualityHtml = QUALITY_OPTIONS.map(q => {
      let note = q.sub;
      if (q.id === 'atmos' && !caps.atmos) note = '空間DSP変換で再生';
      if (q.id === 'lossless' && !caps.flac) note = 'ALAC / 高音質へ自動切替';
      const active = cfg.audioQuality === q.id ? 'active' : '';
      return `<button type="button" class="sc-dsp-chip ${active}" data-q="${q.id}">${q.label}<small>${note}</small></button>`;
    }).join('');

    const spatialHtml = SPATIAL_MODES.map(m => {
      const active = cfg.spatialMode === m.id ? 'active' : '';
      return `<button type="button" class="sc-dsp-chip ${active}" data-spatial="${m.id}">${m.label}<small>${m.desc}</small></button>`;
    }).join('');

    const presetHtml = Object.entries(EQ_PRESETS).map(([k, p]) => {
      const active = cfg.preset === k ? 'active' : '';
      return `<button type="button" class="sc-dsp-chip ${active}" data-preset="${k}">${p.label}</button>`;
    }).join('');

    const eqHtml = EQ_BANDS.map((freq, idx) => {
      const val = Number(cfg.bands[idx] || 0);
      const txt = `${val > 0 ? '+' : ''}${val.toFixed(1)}`;
      return `
        <div class="sc-dsp-eq-col">
          <span class="sc-dsp-eq-val" data-eq-val="${idx}">${txt}</span>
          <input type="range" class="sc-dsp-eq-slider" min="-12" max="12" step="0.5" value="${val}" data-eq-idx="${idx}" aria-label="${EQ_LABELS[idx]}Hz">
          <span class="sc-dsp-eq-lbl">${EQ_LABELS[idx]}</span>
        </div>`;
    }).join('');

    modalEl.innerHTML = `
      <div class="sc-dsp-modal" role="dialog" aria-label="オーディオ・イコライザー設定">
        <div class="sc-dsp-head">
          <div class="sc-dsp-title">
            <span>サウンド・空間オーディオ</span>
            <span class="sc-dsp-badge">${specText}</span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <label class="sc-dsp-toggle"><input type="checkbox" id="sc-dsp-master" ${cfg.enabled ? 'checked' : ''}>DSP有効</label>
            <button type="button" class="sc-dsp-btn" id="sc-dsp-reset">リセット</button>
            <button type="button" class="sc-dsp-btn primary" id="sc-dsp-close">完了</button>
          </div>
        </div>
        <div class="sc-dsp-body">
          <div class="sc-dsp-sec">
            <div class="sc-dsp-sec-title"><span>配信音質・コーデック</span><span>${caps.atmos ? 'Dolby E-AC-3対応' : 'ステレオ出力 + 空間DSP'}</span></div>
            <div class="sc-dsp-chips">${qualityHtml}</div>
          </div>

          <div class="sc-dsp-sec">
            <div class="sc-dsp-sec-title"><span>空間オーディオ</span><span>${SPATIAL_MODES.find(m => m.id === cfg.spatialMode)?.label || 'オフ'}</span></div>
            <div class="sc-dsp-chips">${spatialHtml}</div>
            <div class="sc-dsp-row" style="margin-top:12px;">
              <div class="sc-dsp-slider-box">
                <div class="sc-dsp-slider-top"><span>空間の広がり</span><span id="sc-dsp-sp-val">${cfg.spatialMix}%</span></div>
                <input type="range" id="sc-dsp-spatial-mix" min="0" max="100" step="2" value="${cfg.spatialMix}">
              </div>
              <div class="sc-dsp-slider-box">
                <div class="sc-dsp-slider-top"><span>ステレオ幅</span><span id="sc-dsp-w-val">${cfg.stereoWidth}%</span></div>
                <input type="range" id="sc-dsp-width" min="0" max="160" step="5" value="${cfg.stereoWidth}">
              </div>
            </div>
            <div class="sc-dsp-toggles">
              <label class="sc-dsp-toggle"><input type="checkbox" id="sc-dsp-stable" ${cfg.stableVolume ? 'checked' : ''}>一定音量 (自動均一化)</label>
              <label class="sc-dsp-toggle"><input type="checkbox" id="sc-dsp-crossfeed" ${cfg.crossfeed ? 'checked' : ''}>ヘッドホン クロスフィード</label>
              <label class="sc-dsp-toggle"><input type="checkbox" id="sc-dsp-night" ${cfg.nightMode ? 'checked' : ''}>ナイトモード</label>
            </div>
          </div>

          <div class="sc-dsp-sec">
            <div class="sc-dsp-sec-title"><span>10バンド イコライザー</span><span>${EQ_PRESETS[cfg.preset]?.label || 'カスタム'}</span></div>
            <div class="sc-dsp-chips" style="margin-bottom:10px;">${presetHtml}</div>
            <div class="sc-dsp-eq-grid">${eqHtml}</div>
            <div class="sc-dsp-row" style="margin-top:12px;">
              <div class="sc-dsp-slider-box">
                <div class="sc-dsp-slider-top"><span>低音ブースト</span><span id="sc-dsp-bass-val">${cfg.bassBoost}%</span></div>
                <input type="range" id="sc-dsp-bass" min="0" max="100" step="2" value="${cfg.bassBoost}">
              </div>
              <div class="sc-dsp-slider-box">
                <div class="sc-dsp-slider-top"><span>クリア・解像感</span><span id="sc-dsp-clr-val">${cfg.clarity}%</span></div>
                <input type="range" id="sc-dsp-clarity" min="0" max="100" step="2" value="${cfg.clarity}">
              </div>
            </div>
            <div class="sc-dsp-slider-box" style="margin-top:10px;">
              <div class="sc-dsp-slider-top"><span>プリアンプ</span><span id="sc-dsp-pre-val">${cfg.preampDb > 0 ? '+' : ''}${cfg.preampDb.toFixed(1)} dB</span></div>
              <input type="range" id="sc-dsp-preamp" min="-12" max="12" step="0.5" value="${cfg.preampDb}">
            </div>
          </div>
        </div>
      </div>
    `;

    modalEl.querySelector('#sc-dsp-close').onclick = closeModal;
    modalEl.querySelector('#sc-dsp-reset').onclick = () => {
      saveConfig({ ...DEFAULT_CONFIG, audioQuality: config.audioQuality });
      renderModalContent();
    };
    modalEl.querySelector('#sc-dsp-master').onchange = (e) => {
      saveConfig({ enabled: Boolean(e.target.checked) });
    };
    modalEl.querySelectorAll('[data-q]').forEach(btn => {
      btn.onclick = () => {
        const qId = btn.getAttribute('data-q');
        saveConfig({ audioQuality: qId });
        renderModalContent();
        if (typeof modalContext.onQualityChange === 'function') {
          try { modalContext.onQualityChange(qId); } catch (e) {}
        }
      };
    });
    modalEl.querySelectorAll('[data-spatial]').forEach(btn => {
      btn.onclick = () => {
        saveConfig({ spatialMode: btn.getAttribute('data-spatial'), preset: 'custom' });
        renderModalContent();
      };
    });
    modalEl.querySelectorAll('[data-preset]').forEach(btn => {
      btn.onclick = () => {
        applyPreset(btn.getAttribute('data-preset'));
        renderModalContent();
      };
    });
    modalEl.querySelectorAll('[data-eq-idx]').forEach(inp => {
      inp.oninput = () => {
        const idx = Number(inp.getAttribute('data-eq-idx'));
        const nextBands = config.bands.slice();
        nextBands[idx] = Number(inp.value);
        const valEl = modalEl.querySelector(`[data-eq-val="${idx}"]`);
        if (valEl) valEl.textContent = `${nextBands[idx] > 0 ? '+' : ''}${nextBands[idx].toFixed(1)}`;
        saveConfig({ bands: nextBands, preset: 'custom', enabled: true });
      };
    });
    const bindRange = (id, key, lblId, fmt) => {
      const el = modalEl.querySelector(id);
      if (!el) return;
      el.oninput = () => {
        const v = Number(el.value);
        const lbl = modalEl.querySelector(lblId);
        if (lbl) lbl.textContent = fmt(v);
        saveConfig({ [key]: v, preset: 'custom', enabled: true });
      };
    };
    bindRange('#sc-dsp-spatial-mix', 'spatialMix', '#sc-dsp-sp-val', v => `${v}%`);
    bindRange('#sc-dsp-width', 'stereoWidth', '#sc-dsp-w-val', v => `${v}%`);
    bindRange('#sc-dsp-bass', 'bassBoost', '#sc-dsp-bass-val', v => `${v}%`);
    bindRange('#sc-dsp-clarity', 'clarity', '#sc-dsp-clr-val', v => `${v}%`);
    bindRange('#sc-dsp-preamp', 'preampDb', '#sc-dsp-pre-val', v => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`);

    modalEl.querySelector('#sc-dsp-stable').onchange = (e) => saveConfig({ stableVolume: Boolean(e.target.checked), enabled: true });
    modalEl.querySelector('#sc-dsp-crossfeed').onchange = (e) => saveConfig({ crossfeed: Boolean(e.target.checked), enabled: true });
    modalEl.querySelector('#sc-dsp-night').onchange = (e) => saveConfig({ nightMode: Boolean(e.target.checked), enabled: true });
  }

  function openModal(opts = {}) {
    if (typeof document === 'undefined') return;
    ensureStyles();
    modalContext = {
      onQualityChange: opts.onQualityChange || null,
      audioMeta: opts.audioMeta || null,
      audioTiers: opts.audioTiers || []
    };
    if (!modalEl) {
      modalEl = document.createElement('div');
      modalEl.className = 'sc-dsp-backdrop';
      modalEl.addEventListener('click', (ev) => {
        if (ev.target === modalEl) closeModal();
      });
      document.body.appendChild(modalEl);
    }
    renderModalContent();
    modalEl.style.display = 'flex';
  }

  function closeModal() {
    if (modalEl) modalEl.style.display = 'none';
  }

  global.ScAudioDsp = {
    EQ_BANDS,
    EQ_LABELS,
    EQ_PRESETS,
    SPATIAL_MODES,
    QUALITY_OPTIONS,
    DEFAULT_CONFIG,
    getConfig,
    saveConfig,
    configureServerSync,
    syncFromServer,
    applyPreset,
    attach,
    subscribe,
    detectClientCapabilities,
    pickCompatibleTier,
    pickTierStreamUrl,
    openModal,
    closeModal
  };
})(typeof window !== 'undefined' ? window : globalThis);
