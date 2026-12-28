// StreamCast プレイヤー拡張モジュール
(function () {
    'use strict';

    // ==========================================
    // 1. Zero-RTT インラインマニフェスト pLoader (StreamGuard 100% 維持)
    // ==========================================
    window.scCreateZeroRttPlaylistLoader = function (baseLoader, videoObj, expectedSid) {
        const boot = videoObj && videoObj.fast_hls_bootstrap;
        if (!baseLoader || !boot || !boot.masterM3u8) return baseLoader;
        if (expectedSid && boot.sid && boot.sid !== expectedSid) return baseLoader;
        let masterUsed = false;
        let mediaUsed = false;

        return class ScZeroRttPlaylistLoader extends baseLoader {
            constructor(config) {
                super(config);
                this._zeroRttTimer = null;
                this._zeroRttAborted = false;
            }
            abort() {
                this._zeroRttAborted = true;
                if (this._zeroRttTimer) {
                    clearTimeout(this._zeroRttTimer);
                    this._zeroRttTimer = null;
                }
                try { super.abort(); } catch (e) {}
            }
            destroy() {
                this._zeroRttAborted = true;
                if (this._zeroRttTimer) {
                    clearTimeout(this._zeroRttTimer);
                    this._zeroRttTimer = null;
                }
                try { super.destroy(); } catch (e) {}
            }
            load(context, config, callbacks) {
                try {
                    const rawUrl = String((context && context.url) || '');
                    const absUrl = new URL(rawUrl, window.location.href).href;
                    const now = performance.now();
                    if (!masterUsed && context && context.type === 'manifest' && rawUrl.includes('master.m3u8')) {
                        masterUsed = true;
                        const data = boot.masterM3u8;
                        const stats = {
                            aborted: false,
                            loaded: data.length,
                            total: data.length,
                            chunkCount: 1,
                            bwEstimate: 0,
                            loading: { start: now, first: now, end: now },
                            parsing: { start: 0, end: 0 },
                            buffering: { start: 0, first: 0, end: 0 }
                        };
                        this.context = context;
                        this.stats = stats;
                        this.callbacks = callbacks;
                        this._zeroRttTimer = setTimeout(() => {
                            this._zeroRttTimer = null;
                            if (this._zeroRttAborted) return;
                            try { callbacks.onSuccess({ url: absUrl, data, code: 200 }, stats, context, null); } catch (e) {}
                        }, 0);
                        return;
                    }
                    if (
                        !mediaUsed &&
                        boot.startM3u8 &&
                        boot.startPlaylistPath &&
                        context &&
                        context.type === 'level' &&
                        rawUrl.includes(boot.startPlaylistPath.split('?')[0])
                    ) {
                        mediaUsed = true;
                        if (videoObj) videoObj.fast_hls_bootstrap = null;
                        const data = boot.startM3u8;
                        const stats = {
                            aborted: false,
                            loaded: data.length,
                            total: data.length,
                            chunkCount: 1,
                            bwEstimate: 0,
                            loading: { start: now, first: now, end: now },
                            parsing: { start: 0, end: 0 },
                            buffering: { start: 0, first: 0, end: 0 }
                        };
                        this.context = context;
                        this.stats = stats;
                        this.callbacks = callbacks;
                        this._zeroRttTimer = setTimeout(() => {
                            this._zeroRttTimer = null;
                            if (this._zeroRttAborted) return;
                            try { callbacks.onSuccess({ url: absUrl, data, code: 200 }, stats, context, null); } catch (e) {}
                        }, 0);
                        return;
                    }
                } catch (e) {}
                return super.load(context, config, callbacks);
            }
        };
    };

    function getVideoEl() {
        try {
            if (typeof player !== 'undefined' && player) {
                const tech = typeof player.tech === 'function' ? player.tech({ IWillNotUseThisInPlugins: true }) : null;
                if (tech && typeof tech.el === 'function') return tech.el();
                const el = player.el && player.el();
                if (el) return el.querySelector('video');
            }
        } catch (e) {}
        return document.querySelector('#player-container video');
    }

    function hud(icon, text) {
        if (typeof showHud === 'function') showHud(icon, text);
    }

    function toast(msg, type = 'info', ms = 2500) {
        if (typeof uiToast === 'function') uiToast(msg, type, ms);
    }

    // ==========================================
    // 2. 長押し一時 2倍速再生 (YouTube式)
    // ==========================================
    let hold2xTimer = null;
    let hold2xActive = false;
    let hold2xPrevRate = 1;
    let hold2xStartX = 0;
    let hold2xStartY = 0;
    let hold2xSuppressClickUntil = 0;

    function clearAccidentalSelection() {
        try {
            const sel = window.getSelection && window.getSelection();
            if (sel && sel.rangeCount > 0) sel.removeAllRanges();
        } catch (e) {}
    }

    function startHold2x() {
        if (scScreenLocked || (typeof isLiveMode !== 'undefined' && isLiveMode)) return;
        if (typeof player === 'undefined' || !player || player.paused() || player.ended()) return;
        clearAccidentalSelection();
        hold2xPrevRate = Number(player.playbackRate() || 1);
        hold2xActive = true;
        try { player.playbackRate(2.0); } catch (e) {}
        const pill = document.getElementById('sc-hold-2x-pill');
        if (pill) pill.style.display = 'flex';
    }

    function endHold2x() {
        if (hold2xTimer) { clearTimeout(hold2xTimer); hold2xTimer = null; }
        if (!hold2xActive) return;
        hold2xActive = false;
        hold2xSuppressClickUntil = Date.now() + 350;
        if (typeof player !== 'undefined' && player) {
            try { player.playbackRate(hold2xPrevRate || 1); } catch (e) {}
        }
        const pill = document.getElementById('sc-hold-2x-pill');
        if (pill) pill.style.display = 'none';
    }

    function isInteractivePlayerTarget(target) {
        if (!target || !target.closest) return false;
        return Boolean(target.closest('.vjs-control-bar, #settings-menu, #subtitle-style-modal, #next-ep-box, #sc-endscreen-overlay, #sc-screen-lock-overlay, #sc-stats-panel, button, a, input, select'));
    }

    function initHold2xAndPinchZoom() {
        const container = document.getElementById('player-container');
        if (!container || container._scHoldZoomBound) return;
        container._scHoldZoomBound = true;

        // 長押し時の文字選択・iOSコールアウト・動画ソース/右クリックメニューを完全抑止
        container.addEventListener('contextmenu', (e) => {
            if (!e.target || !e.target.closest || !e.target.closest('input, textarea')) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);
        container.addEventListener('selectstart', (e) => {
            if (!e.target || !e.target.closest || !e.target.closest('input, textarea')) {
                e.preventDefault();
            }
        }, true);
        container.addEventListener('dragstart', (e) => {
            e.preventDefault();
        }, true);

        let pinchStartDist = 0;

        container.addEventListener('touchstart', (e) => {
            if (scScreenLocked) return;
            if (e.touches && e.touches.length === 2) {
                endHold2x();
                const dx = e.touches[0].clientX - e.touches[1].clientX;
                const dy = e.touches[0].clientY - e.touches[1].clientY;
                pinchStartDist = Math.hypot(dx, dy);
                return;
            }
            if (e.touches && e.touches.length === 1 && !isInteractivePlayerTarget(e.target)) {
                clearAccidentalSelection();
                hold2xStartX = e.touches[0].clientX;
                hold2xStartY = e.touches[0].clientY;
                if (hold2xTimer) clearTimeout(hold2xTimer);
                hold2xTimer = setTimeout(startHold2x, 340);
            }
        }, { passive: true });

        container.addEventListener('touchmove', (e) => {
            if (e.touches && e.touches.length === 2 && pinchStartDist > 20) {
                const dx = e.touches[0].clientX - e.touches[1].clientX;
                const dy = e.touches[0].clientY - e.touches[1].clientY;
                const dist = Math.hypot(dx, dy);
                const ratio = dist / pinchStartDist;
                if (ratio > 1.18 && !scZoomFill) {
                    toggleVideoZoomFill(true);
                    pinchStartDist = dist;
                } else if (ratio < 0.84 && scZoomFill) {
                    toggleVideoZoomFill(false);
                    pinchStartDist = dist;
                }
                return;
            }
            if (hold2xTimer && e.touches && e.touches.length === 1) {
                const dx = Math.abs(e.touches[0].clientX - hold2xStartX);
                const dy = Math.abs(e.touches[0].clientY - hold2xStartY);
                if (dx > 14 || dy > 14) { clearTimeout(hold2xTimer); hold2xTimer = null; }
            }
        }, { passive: true });

        container.addEventListener('touchend', () => { pinchStartDist = 0; endHold2x(); }, { passive: true });
        container.addEventListener('touchcancel', () => { pinchStartDist = 0; endHold2x(); }, { passive: true });

        container.addEventListener('mousedown', (e) => {
            if (scScreenLocked || e.button !== 0 || isInteractivePlayerTarget(e.target)) return;
            clearAccidentalSelection();
            hold2xStartX = e.clientX;
            hold2xStartY = e.clientY;
            if (hold2xTimer) clearTimeout(hold2xTimer);
            hold2xTimer = setTimeout(startHold2x, 360);
        });
        container.addEventListener('mousemove', (e) => {
            if (hold2xTimer && (Math.abs(e.clientX - hold2xStartX) > 12 || Math.abs(e.clientY - hold2xStartY) > 12)) {
                clearTimeout(hold2xTimer); hold2xTimer = null;
            }
        });
        window.addEventListener('mouseup', endHold2x);
        window.addEventListener('blur', endHold2x);

        container.addEventListener('click', (e) => {
            if (Date.now() < hold2xSuppressClickUntil) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);
    }

    // ==========================================
    // 3. 画面ロック (誤タップ防止) & ピンチズーム (全画面フィット)
    // ==========================================
    let scScreenLocked = false;
    let scLockHintTimer = null;

    window.toggleScreenLock = function (force) {
        const next = typeof force === 'boolean' ? force : !scScreenLocked;
        scScreenLocked = next;
        const ov = document.getElementById('sc-screen-lock-overlay');
        const btn = document.getElementById('sc-screen-unlock-btn');
        if (ov) {
            ov.style.display = next ? 'flex' : 'none';
        }
        if (next) {
            if (typeof toggleSettingsMenu === 'function') toggleSettingsMenu(false);
            if (btn) btn.style.opacity = '1';
            clearTimeout(scLockHintTimer);
            scLockHintTimer = setTimeout(() => { if (btn && scScreenLocked) btn.style.opacity = '0.28'; }, 2400);
            hud('fa-lock', '画面ロック ON');
        } else {
            hud('fa-lock-open', '画面ロック解除');
        }
    };

    window.pulseScreenUnlockHint = function () {
        const btn = document.getElementById('sc-screen-unlock-btn');
        if (!btn) return;
        btn.style.opacity = '1';
        clearTimeout(scLockHintTimer);
        scLockHintTimer = setTimeout(() => { if (btn && scScreenLocked) btn.style.opacity = '0.28'; }, 2400);
    };

    let scZoomFill = false;
    window.toggleVideoZoomFill = function (force) {
        const next = typeof force === 'boolean' ? force : !scZoomFill;
        scZoomFill = next;
        const v = getVideoEl();
        if (v) v.style.objectFit = next ? 'cover' : 'contain';
        const b = document.getElementById('settings-zoom-badge');
        if (b) {
            b.textContent = next ? '拡大' : '標準';
            b.className = next
                ? 'text-[9px] font-black px-1.5 py-0.5 rounded-full bg-[#00a8e1] text-black shrink-0'
                : 'text-[9px] font-black px-1.5 py-0.5 rounded-full bg-white/10 text-gray-400 shrink-0';
        }
        hud(next ? 'fa-expand' : 'fa-compress', next ? 'ズーム: 画面に合わせる (黒帯カット)' : 'ズーム: 標準');
    };

    // ==========================================
    // 4. Prime Video風 ダイアログブースト (Web Audio API 声くっきり)
    // ==========================================
    let scDialogueBoost = (function () {
        try {
            const v = localStorage.getItem('sc_dialogue_boost');
            if (v === 'medium' || v === 'high' || v === 'off') return v;
        } catch (e) {}
        return 'off';
    })();
    let scAudioCtx = null;
    let scVoiceFilter = null;
    let scHighpass = null;
    let scCompressor = null;
    let scAudioBoundEl = null;

    function ensureAudioBoostGraph() {
        const v = getVideoEl();
        if (!v) return false;
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return false;
        try {
            if (!scAudioCtx) scAudioCtx = new AudioCtx();
            if (scAudioCtx.state === 'suspended') scAudioCtx.resume().catch(() => {});
            if (scAudioBoundEl !== v) {
                const src = scAudioCtx.createMediaElementSource(v);
                scHighpass = scAudioCtx.createBiquadFilter();
                scHighpass.type = 'highpass';
                scHighpass.frequency.value = 110;

                scVoiceFilter = scAudioCtx.createBiquadFilter();
                scVoiceFilter.type = 'peaking';
                scVoiceFilter.frequency.value = 2500;
                scVoiceFilter.Q.value = 1.05;
                scVoiceFilter.gain.value = 0;

                scCompressor = scAudioCtx.createDynamicsCompressor();
                scCompressor.threshold.value = -24;
                scCompressor.knee.value = 18;
                scCompressor.ratio.value = 1;
                scCompressor.attack.value = 0.005;
                scCompressor.release.value = 0.15;

                src.connect(scHighpass);
                scHighpass.connect(scVoiceFilter);
                scVoiceFilter.connect(scCompressor);
                scCompressor.connect(scAudioCtx.destination);
                scAudioBoundEl = v;
            }
            return true;
        } catch (e) {
            return false;
        }
    }

    function applyDialogueBoostNow() {
        const badge = document.getElementById('settings-cur-dboost');
        const labelMap = { off: 'OFF', medium: '中', high: '強' };
        if (badge) {
            badge.textContent = labelMap[scDialogueBoost] || 'OFF';
            badge.className = scDialogueBoost === 'off'
                ? 'text-[10px] font-black px-2 py-0.5 rounded-full bg-white/10 text-gray-400'
                : 'text-[10px] font-black px-2 py-0.5 rounded-full bg-sky-400 text-black';
        }
        if (scDialogueBoost === 'off' && !scAudioCtx) return;
        if (!ensureAudioBoostGraph()) return;
        if (scDialogueBoost === 'off') {
            scHighpass.frequency.value = 20;
            scVoiceFilter.gain.value = 0;
            scCompressor.ratio.value = 1;
        } else if (scDialogueBoost === 'medium') {
            scHighpass.frequency.value = 115;
            scVoiceFilter.gain.value = 4.5;
            scCompressor.threshold.value = -22;
            scCompressor.ratio.value = 3.2;
        } else {
            scHighpass.frequency.value = 145;
            scVoiceFilter.gain.value = 8.5;
            scCompressor.threshold.value = -28;
            scCompressor.ratio.value = 5.5;
        }
    }

    window.cycleDialogueBoost = function () {
        const order = ['off', 'medium', 'high'];
        scDialogueBoost = order[(order.indexOf(scDialogueBoost) + 1) % order.length];
        try { localStorage.setItem('sc_dialogue_boost', scDialogueBoost); } catch (e) {}
        applyDialogueBoostNow();
        const names = { off: '声くっきり: OFF', medium: '声くっきり: 中 (Dialogue Boost)', high: '声くっきり: 強 (Dialogue Boost)' };
        hud('fa-ear-listen', names[scDialogueBoost]);
    };

    // ==========================================
    // 5. YouTube風 アンビエントモード (省電力キャンバス発光)
    // ==========================================
    let scAmbientEnabled = (function () {
        try { return localStorage.getItem('sc_ambient_mode') === '1'; } catch (e) { return false; }
    })();
    let scAmbientTimer = null;

    function updateAmbientUI() {
        const b = document.getElementById('settings-ambient-badge');
        if (b) {
            b.textContent = scAmbientEnabled ? 'ON' : 'OFF';
            b.className = scAmbientEnabled
                ? 'text-[9px] font-black px-1.5 py-0.5 rounded-full bg-[#00a8e1] text-black shrink-0'
                : 'text-[9px] font-black px-1.5 py-0.5 rounded-full bg-white/10 text-gray-400 shrink-0';
        }
        const canvas = document.getElementById('sc-ambient-canvas');
        if (canvas) canvas.classList.toggle('hidden', !scAmbientEnabled);
    }

    function tickAmbientGlow() {
        if (!scAmbientEnabled || document.hidden) return;
        const v = getVideoEl();
        const canvas = document.getElementById('sc-ambient-canvas');
        if (!v || !canvas || v.paused || v.ended || v.readyState < 2) return;
        try {
            const ctx = canvas.getContext('2d');
            if (ctx) ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        } catch (e) {}
    }

    window.toggleAmbientMode = function (force) {
        scAmbientEnabled = typeof force === 'boolean' ? force : !scAmbientEnabled;
        try { localStorage.setItem('sc_ambient_mode', scAmbientEnabled ? '1' : '0'); } catch (e) {}
        updateAmbientUI();
        if (scAmbientTimer) { clearInterval(scAmbientTimer); scAmbientTimer = null; }
        if (scAmbientEnabled) {
            tickAmbientGlow();
            scAmbientTimer = setInterval(tickAmbientGlow, 280);
        }
        hud('fa-sun', scAmbientEnabled ? 'アンビエントモード ON' : 'アンビエントモード OFF');
    };

    // ==========================================
    // 6. 詳細統計情報 (Stats for Nerds)
    // ==========================================
    let scStatsTimer = null;

    function renderStatsForNerds() {
        const body = document.getElementById('sc-stats-body');
        if (!body) return;
        const v = getVideoEl();
        const hls = typeof scHls !== 'undefined' ? scHls : null;
        const vid = typeof videoId !== 'undefined' ? videoId : '-';
        const curW = v ? (v.videoWidth || 0) : 0;
        const curH = v ? (v.videoHeight || 0) : 0;
        const q = (v && typeof v.getVideoPlaybackQuality === 'function') ? v.getVideoPlaybackQuality() : null;
        const dropped = q ? `${q.droppedVideoFrames} / ${q.totalVideoFrames}` : '-';
        let bufAhead = 0;
        if (v && v.buffered && v.buffered.length > 0) {
            const ct = v.currentTime || 0;
            for (let i = 0; i < v.buffered.length; i++) {
                if (v.buffered.start(i) <= ct + 0.5 && v.buffered.end(i) >= ct) {
                    bufAhead = Math.max(0, v.buffered.end(i) - ct);
                    break;
                }
            }
        }
        const bwMbps = (hls && isFinite(hls.bandwidthEstimate)) ? (hls.bandwidthEstimate / 1e6).toFixed(2) + ' Mbps' : '-';
        const curLvl = (hls && hls.levels && hls.currentLevel >= 0) ? hls.levels[hls.currentLevel] : null;
        const lvlBr = curLvl && curLvl.bitrate ? Math.round(curLvl.bitrate / 1000) + ' kbps' : '-';
        const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
        const netStr = conn ? `${conn.effectiveType || '-'} / ${conn.downlink || '-'}Mbps / RTT ${conn.rtt || '-'}ms` : 'N/A';
        const eng = hls ? 'hls.js (progressive + Zero-RTT)' : 'Native HLS';

        body.innerHTML = [
            ['Video ID', vid],
            ['Engine', eng],
            ['Viewport / Res', `${curW}x${curH} (${lvlBr})`],
            ['Est. Bandwidth', bwMbps],
            ['Buffer Ahead', `${bufAhead.toFixed(1)} s`],
            ['Dropped Frames', dropped],
            ['Network', netStr],
            ['Dialogue Boost', scDialogueBoost.toUpperCase()]
        ].map(([k, val]) => `<div class="flex justify-between gap-3"><span class="text-gray-400">${k}</span><span class="text-white font-mono text-right">${scEscapeHtml(String(val))}</span></div>`).join('');
    }

    window.toggleStatsForNerds = function (force) {
        const panel = document.getElementById('sc-stats-panel');
        if (!panel) return;
        const currentlyHidden = panel.style.display === 'none' || getComputedStyle(panel).display === 'none';
        const show = typeof force === 'boolean' ? force : currentlyHidden;
        panel.style.display = show ? 'block' : 'none';
        if (scStatsTimer) { clearInterval(scStatsTimer); scStatsTimer = null; }
        if (show) {
            if (typeof toggleSettingsMenu === 'function') toggleSettingsMenu(false);
            renderStatsForNerds();
            scStatsTimer = setInterval(renderStatsForNerds, 1000);
        }
    };

    // ==========================================
    // 7. マルチ音声トラック切替 (吹替 / 原音 / 副音声)
    // ==========================================
    let scAudioTracksList = [];
    let scSelectedAudioTrackIdx = 0;
    let scAltAudioEl = null;
    let scAltAudioSyncTimer = null;

    function stopAltAudioTrack() {
        if (scAltAudioSyncTimer) { clearInterval(scAltAudioSyncTimer); scAltAudioSyncTimer = null; }
        if (scAltAudioEl) {
            try { scAltAudioEl.pause(); scAltAudioEl.removeAttribute('src'); scAltAudioEl.load(); } catch (e) {}
            scAltAudioEl = null;
        }
        const v = getVideoEl();
        if (v) v.muted = false;
    }

    window.loadVideoAudioTracks = async function (vid) {
        stopAltAudioTrack();
        scSelectedAudioTrackIdx = 0;
        scAudioTracksList = [];
        const curLbl = document.getElementById('settings-cur-audio');
        if (curLbl) curLbl.textContent = '標準';
        if (!vid || (typeof isLiveMode !== 'undefined' && isLiveMode)) return;
        try {
            const res = await fetch(`/video/api/videos/${encodeURIComponent(vid)}/audio-tracks`, { credentials: 'same-origin' });
            if (!res.ok) return;
            const d = await res.json();
            scAudioTracksList = Array.isArray(d.tracks) ? d.tracks : [];
            renderAudioTrackOptions();
        } catch (e) {}
    };

    function renderAudioTrackOptions() {
        const box = document.getElementById('audio-options');
        const curLbl = document.getElementById('settings-cur-audio');
        if (!box) return;
        if (!scAudioTracksList || scAudioTracksList.length <= 1) {
            box.innerHTML = '<div class="px-3 py-2 text-[11px] text-gray-400">標準音声（1トラック）</div>';
            if (curLbl) curLbl.textContent = '標準';
            return;
        }
        const curTrack = scAudioTracksList[scSelectedAudioTrackIdx] || scAudioTracksList[0];
        if (curLbl && curTrack) curLbl.textContent = curTrack.title || `音声 ${scSelectedAudioTrackIdx + 1}`;
        box.innerHTML = scAudioTracksList.map((t, idx) => {
            const act = idx === scSelectedAudioTrackIdx;
            return `<button type="button" onclick="selectVideoAudioTrack(${idx})" class="w-full px-3 py-2 rounded-xl text-left flex items-center justify-between ${act ? 'bg-[#00a8e1]/20 text-[#00a8e1] font-bold' : 'hover:bg-white/10 text-gray-200'}">
                <span class="truncate">${scEscapeHtml(t.title || `音声 ${idx + 1}`)} <span class="text-[10px] text-gray-400">(${scEscapeHtml(t.language || '')})</span></span>
                ${act ? '<i class="fas fa-check text-[10px]"></i>' : ''}
            </button>`;
        }).join('');
    }
    window.renderAudioTrackOptions = renderAudioTrackOptions;

    window.selectVideoAudioTrack = async function (idx) {
        const targetIdx = Math.max(0, Number(idx) || 0);
        scSelectedAudioTrackIdx = targetIdx;
        renderAudioTrackOptions();
        if (typeof toggleSettingsMenu === 'function') toggleSettingsMenu(false);
        if (targetIdx === 0) {
            stopAltAudioTrack();
            hud('fa-volume-high', '音声: 標準トラック');
            return;
        }
        const v = getVideoEl();
        const vid = typeof videoId !== 'undefined' ? videoId : '';
        const tok = (typeof currentVideo !== 'undefined' && currentVideo && currentVideo.stream_token) || '';
        if (!v || !vid || !tok) return;

        stopAltAudioTrack();
        const url = `/video/stream/${encodeURIComponent(vid)}/audio_track_${targetIdx}.m4a?st=${encodeURIComponent(tok)}`;
        const aud = new Audio();
        aud.preload = 'auto';
        aud.src = url;
        aud.volume = v.volume;
        aud.playbackRate = v.playbackRate || 1;
        scAltAudioEl = aud;
        v.muted = true;

        const syncNow = () => {
            if (!scAltAudioEl || scAltAudioEl !== aud || !v) return;
            aud.volume = v.volume;
            aud.playbackRate = v.playbackRate || 1;
            if (Math.abs((aud.currentTime || 0) - (v.currentTime || 0)) > 0.14) {
                try { aud.currentTime = v.currentTime || 0; } catch (e) {}
            }
            if (v.paused && !aud.paused) aud.pause();
            else if (!v.paused && aud.paused && aud.readyState >= 2) aud.play().catch(() => {});
        };
        aud.addEventListener('canplay', syncNow);
        scAltAudioSyncTimer = setInterval(syncNow, 350);
        const tr = scAudioTracksList[targetIdx];
        hud('fa-language', `音声切替: ${(tr && tr.title) || `トラック ${targetIdx + 1}`}`);
    };

    // ==========================================
    // 8. OP/ED 完全自動スキップ設定
    // ==========================================
    let scAutoSkipOpEd = (function () {
        try { return localStorage.getItem('sc_auto_skip_op') === '1'; } catch (e) { return false; }
    })();
    let scAutoSkippedChapterKeys = new Set();
    let scLastAutoSkipFromSec = null;

    function updateAutoSkipUI() {
        const b = document.getElementById('settings-cur-autoskip');
        if (b) {
            b.textContent = scAutoSkipOpEd ? 'ON' : 'OFF';
            b.className = scAutoSkipOpEd
                ? 'text-[10px] font-black px-2 py-0.5 rounded-full bg-[#00a8e1] text-black'
                : 'text-[10px] font-black px-2 py-0.5 rounded-full bg-white/10 text-gray-400';
        }
    }

    window.toggleAutoSkipOpEd = function () {
        scAutoSkipOpEd = !scAutoSkipOpEd;
        try { localStorage.setItem('sc_auto_skip_op', scAutoSkipOpEd ? '1' : '0'); } catch (e) {}
        updateAutoSkipUI();
        hud('fa-forward', scAutoSkipOpEd ? 'OP/ED 自動スキップ ON' : 'OP/ED 自動スキップ OFF');
    };

    window.undoLastAutoSkip = function () {
        if (scLastAutoSkipFromSec !== null && typeof player !== 'undefined' && player) {
            player.currentTime(scLastAutoSkipFromSec);
            scLastAutoSkipFromSec = null;
        }
    };

    function checkAutoSkipTick() {
        if (!scAutoSkipOpEd || (typeof isLiveMode !== 'undefined' && isLiveMode)) return;
        if (typeof player === 'undefined' || !player || player.paused()) return;
        const btn = document.getElementById('skip-chapter-btn');
        if (!btn || btn.style.display === 'none') return;
        const vid = typeof videoId !== 'undefined' ? videoId : '';
        const lbl = (document.getElementById('skip-chapter-label')?.textContent || '').trim();
        const key = `${vid}:${lbl}:${Math.floor((player.currentTime() || 0) / 30)}`;
        if (scAutoSkippedChapterKeys.has(key)) return;
        scAutoSkippedChapterKeys.add(key);
        scLastAutoSkipFromSec = Math.max(0, (player.currentTime() || 0) - 0.5);
        if (typeof skipCurrentSpecialChapter === 'function') {
            skipCurrentSpecialChapter();
            toast(`${lbl || 'OP/ED'} を自動スキップしました`, 'info', 3000);
        }
    }

    // ==========================================
    // 9. 字幕自動翻訳 (VTT翻訳→即時表示)
    // ==========================================
    window.translateSubtitleTo = async function (targetLang) {
        const vid = typeof videoId !== 'undefined' ? videoId : '';
        if (!vid) return;
        const srcFile = (typeof activeSubtitleFile !== 'undefined' && activeSubtitleFile)
            || (typeof availableSubtitles !== 'undefined' && Array.isArray(availableSubtitles) && availableSubtitles[0] && availableSubtitles[0].filename)
            || '';
        if (!srcFile) {
            toast('翻訳元となる字幕トラックがありません（先にWhisper等で字幕を作成してください）', 'info', 3500);
            return;
        }
        toast(`字幕を ${targetLang} へ自動翻訳中...`, 'info', 4000);
        try {
            const token = localStorage.getItem('token');
            const res = await fetch(`/video/api/videos/${encodeURIComponent(vid)}/subtitles/translate`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(token ? { 'Authorization': `Bearer ${token}` } : {})
                },
                credentials: 'same-origin',
                body: JSON.stringify({ sourceFile: srcFile, targetLang })
            });
            const d = await res.json();
            if (!res.ok || !d.vtt) {
                toast(d.error || '字幕翻訳に失敗しました', 'error', 3500);
                return;
            }
            if (typeof loadSubtitles === 'function') {
                await loadSubtitles(vid);
            }
            if (typeof selectSubtitleTrack === 'function' && d.filename) {
                selectSubtitleTrack(d.filename, false);
            }
            if (typeof toggleSettingsMenu === 'function') toggleSettingsMenu(false);
            toast(`自動翻訳字幕 (${targetLang}) を表示しました`, 'success', 2500);
        } catch (e) {
            toast('字幕翻訳中にエラーが発生しました', 'error', 3000);
        }
    };

    // ==========================================
    // 10. エンドスクリーン (終了15秒前のおすすめカード)
    // ==========================================
    let scEndScreenDismissedVid = '';

    window.dismissEndScreen = function () {
        scEndScreenDismissedVid = (typeof videoId !== 'undefined' ? videoId : '') || 'x';
        const el = document.getElementById('sc-endscreen-overlay');
        if (el) el.style.display = 'none';
    };

    function updateEndScreenTick() {
        const el = document.getElementById('sc-endscreen-overlay');
        if (!el) return;
        if ((typeof isLiveMode !== 'undefined' && isLiveMode) || typeof player === 'undefined' || !player) {
            el.style.display = 'none';
            return;
        }
        const dur = Number(player.duration() || 0);
        const cur = Number(player.currentTime() || 0);
        const vid = typeof videoId !== 'undefined' ? videoId : '';
        const rem = dur - cur;
        if (dur < 45 || rem > 15 || rem <= 1.2 || scEndScreenDismissedVid === vid || player.ended()) {
            if (el.style.display !== 'none') el.style.display = 'none';
            return;
        }
        if (el.dataset.renderedVid !== vid) {
            const cards = [];
            if (typeof nextEpisode !== 'undefined' && nextEpisode && nextEpisode.id) {
                cards.push({ id: nextEpisode.id, title: nextEpisode.title, thumb: nextEpisode.thumbnail, badge: '次の動画' });
            }
            const recLinks = Array.from(document.querySelectorAll('#watch-recommend-list a[href*="watch.html"]'));
            for (const a of recLinks) {
                if (cards.length >= 2) break;
                try {
                    const u = new URL(a.href, location.origin);
                    const rid = u.searchParams.get('id');
                    if (!rid || rid === vid || cards.some(c => c.id === rid)) continue;
                    const img = a.querySelector('img');
                    const titleEl = a.querySelector('h4, .font-bold, .line-clamp-2');
                    cards.push({
                        id: rid,
                        title: (titleEl && titleEl.textContent.trim()) || 'おすすめ動画',
                        thumbUrl: img ? img.src : '/video/default_thumb.jpg',
                        badge: 'おすすめ'
                    });
                } catch (e) {}
            }
            if (cards.length === 0) return;
            const box = document.getElementById('sc-endscreen-cards');
            if (box) {
                box.innerHTML = cards.map(c => {
                    const thumbSrc = c.thumbUrl || `/video/stream/${encodeURIComponent(c.id)}/${encodeURIComponent(c.thumb || 'thumbnail.jpg')}`;
                    return `<a href="/video/watch.html?id=${encodeURIComponent(c.id)}" class="group block w-36 sm:w-44 bg-black/80 hover:bg-black/95 border border-white/20 hover:border-[#00a8e1] rounded-xl overflow-hidden shadow-2xl transition-all">
                        <div class="relative aspect-video bg-black">
                            <img src="${thumbSrc}" class="w-full h-full object-cover" onerror="this.src='/video/default_thumb.jpg'">
                            <span class="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-[#00a8e1] text-black text-[9px] font-black">${c.badge}</span>
                        </div>
                        <div class="p-1.5 text-[10px] font-bold text-white line-clamp-2 leading-tight">${scEscapeHtml(c.title)}</div>
                    </a>`;
                }).join('');
            }
            el.dataset.renderedVid = vid;
        }
        el.style.display = 'block';
    }

    // ==========================================
    // 11. ライブ DVR「LIVEに戻る」ボタン & ライブアンケート (投票)
    // ==========================================
    function checkLiveDvrTick() {
        const btn = document.getElementById('sc-live-dvr-btn');
        if (!btn) return;
        if (typeof isLiveMode === 'undefined' || !isLiveMode || typeof player === 'undefined' || !player) {
            btn.style.display = 'none';
            return;
        }
        const v = getVideoEl();
        if (!v || !v.seekable || v.seekable.length === 0) {
            btn.style.display = 'none';
            return;
        }
        const liveEdge = v.seekable.end(v.seekable.length - 1);
        const behind = liveEdge - (v.currentTime || 0);
        btn.style.display = behind >= 15 ? 'inline-flex' : 'none';
    }

    window.jumpBackToLiveEdge = function () {
        if (typeof isLiveMode === 'undefined' || !isLiveMode) return;
        const v = getVideoEl();
        if (!v || !v.seekable || v.seekable.length === 0) return;
        const liveEdge = v.seekable.end(v.seekable.length - 1);
        v.currentTime = Math.max(0, liveEdge - 2);
        v.play().catch(() => {});
        const btn = document.getElementById('sc-live-dvr-btn');
        if (btn) btn.style.display = 'none';
        hud('fa-broadcast-tower', '最新ライブへ復帰');
    };

    let scMyPollVote = null;
    window.renderLivePollUpdate = function (poll) {
        const card = document.getElementById('live-poll-card');
        if (!card) return;
        if (!poll || (!poll.options || poll.options.length === 0)) {
            card.classList.add('hidden');
            return;
        }
        if (poll.myVote !== undefined && poll.myVote !== null) scMyPollVote = poll.myVote;
        const total = Math.max(0, Number(poll.totalVotes) || 0);
        const isMod = Boolean(typeof currentUser !== 'undefined' && currentUser && typeof currentLiveStream !== 'undefined' && currentLiveStream && (Number(currentLiveStream.uploader_id) === Number(currentUser.id) || currentUser.role === 'admin'));
        card.classList.remove('hidden');
        card.innerHTML = `
            <div class="flex items-center justify-between gap-2">
                <span class="text-[11px] font-black text-sky-300 flex items-center gap-1.5"><i class="fas fa-poll"></i> ${poll.closed ? 'アンケート終了' : 'ライブ投票'} (${total}票)</span>
                ${isMod && !poll.closed ? `<button type="button" onclick="closeActiveLivePoll()" class="text-[10px] text-gray-400 hover:text-red-400 font-bold">締め切る</button>` : ''}
            </div>
            <div class="text-xs font-bold text-white">${scEscapeHtml(poll.question)}</div>
            <div class="space-y-1.5">
                ${poll.options.map(opt => {
                    const pct = total > 0 ? Math.round((opt.votes / total) * 100) : 0;
                    const picked = scMyPollVote === opt.id;
                    return `<button type="button" ${poll.closed ? 'disabled' : `onclick="voteLivePoll(${opt.id})"`} class="relative w-full text-left overflow-hidden rounded-lg border ${picked ? 'border-[#00a8e1]' : 'border-white/15'} bg-black/40 px-2.5 py-1.5 text-[11px] hover:border-[#00a8e1]/70 transition-colors">
                        <div class="absolute inset-y-0 left-0 ${picked ? 'bg-[#00a8e1]/30' : 'bg-white/10'} transition-all duration-300" style="width:${pct}%"></div>
                        <div class="relative flex items-center justify-between gap-2">
                            <span class="font-semibold text-white truncate">${picked ? '<i class="fas fa-check text-[#00a8e1] mr-1"></i>' : ''}${scEscapeHtml(opt.text)}</span>
                            <span class="font-mono text-[10px] text-sky-300 shrink-0">${pct}% (${opt.votes})</span>
                        </div>
                    </button>`;
                }).join('')}
            </div>
        `;
    };

    window.promptCreateLivePoll = async function () {
        const q = typeof uiPrompt === 'function'
            ? await uiPrompt('アンケートの質問を入力してください', 'ライブアンケート作成', { placeholder: '例: 次の企画はどれがいい？' })
            : prompt('アンケートの質問');
        if (!q || !q.trim()) return;
        const optsRaw = typeof uiPrompt === 'function'
            ? await uiPrompt('選択肢をカンマ区切りで2〜4個入力してください', '選択肢', { placeholder: '例: 雑談, ゲーム, 歌枠' })
            : prompt('選択肢（カンマ区切り）');
        if (!optsRaw) return;
        const options = optsRaw.split(/[,、\n]+/).map(s => s.trim()).filter(Boolean).slice(0, 4);
        if (options.length < 2) { toast('選択肢は2つ以上入力してください', 'info'); return; }
        if (typeof liveWs !== 'undefined' && liveWs && liveWs.readyState === WebSocket.OPEN) {
            liveWs.send(JSON.stringify({
                type: 'live_poll_create',
                streamId: typeof currentLiveStream !== 'undefined' && currentLiveStream ? currentLiveStream.id : '',
                token: localStorage.getItem('token') || undefined,
                question: q.trim(),
                options
            }));
        }
    };

    window.voteLivePoll = function (optionId) {
        if (!localStorage.getItem('token')) { toast('投票にはログインが必要です', 'info'); return; }
        scMyPollVote = optionId;
        if (typeof liveWs !== 'undefined' && liveWs && liveWs.readyState === WebSocket.OPEN) {
            liveWs.send(JSON.stringify({
                type: 'live_poll_vote',
                streamId: typeof currentLiveStream !== 'undefined' && currentLiveStream ? currentLiveStream.id : '',
                token: localStorage.getItem('token') || undefined,
                optionId
            }));
        }
    };

    window.closeActiveLivePoll = function () {
        if (typeof liveWs !== 'undefined' && liveWs && liveWs.readyState === WebSocket.OPEN) {
            liveWs.send(JSON.stringify({
                type: 'live_poll_close',
                streamId: typeof currentLiveStream !== 'undefined' && currentLiveStream ? currentLiveStream.id : '',
                token: localStorage.getItem('token') || undefined
            }));
        }
    };

    // ==========================================
    // 13. Chromecast (Google Cast SDK) 連携
    // ==========================================
    let scCastSdkLoaded = false;
    window.triggerChromecastSession = function () {
        const startCast = () => {
            try {
                if (!window.cast || !window.cast.framework) {
                    toast('このブラウザではChromecastが利用できません（Chrome/Edgeでお試しください）', 'info', 3500);
                    return;
                }
                const ctx = window.cast.framework.CastContext.getInstance();
                ctx.setOptions({
                    receiverApplicationId: window.chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
                    autoJoinPolicy: window.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
                });
                ctx.requestSession().then(() => {
                    const session = ctx.getCurrentSession();
                    const vid = typeof videoId !== 'undefined' ? videoId : '';
                    const hlsUrl = (typeof getCurrentPlayerUrl === 'function' && getCurrentPlayerUrl()) || '';
                    if (!session || !hlsUrl) return;
                    const absUrl = new URL(hlsUrl, location.origin).href;
                    const mediaInfo = new window.chrome.cast.media.MediaInfo(absUrl, 'application/x-mpegurl');
                    mediaInfo.metadata = new window.chrome.cast.media.GenericMediaMetadata();
                    mediaInfo.metadata.title = (typeof currentVideo !== 'undefined' && currentVideo && currentVideo.title) || 'StreamCast';
                    const req = new window.chrome.cast.media.LoadRequest(mediaInfo);
                    req.currentTime = (typeof player !== 'undefined' && player) ? (player.currentTime() || 0) : 0;
                    session.loadMedia(req).then(() => toast('Chromecastへ送信しました', 'success'));
                }).catch(() => {});
            } catch (e) {
                toast('Chromecastの起動に失敗しました', 'info', 3000);
            }
        };
        if (window.cast && window.cast.framework) return startCast();
        if (!scCastSdkLoaded) {
            scCastSdkLoaded = true;
            window.__onGCastApiAvailable = (isAvail) => { if (isAvail) startCast(); };
            const s = document.createElement('script');
            s.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
            s.onerror = () => toast('Google Cast SDKを読み込めませんでした', 'info', 3000);
            document.head.appendChild(s);
        } else {
            toast('Chromecastデバイスを検索中...（Chromeブラウザで同一Wi-Fiに接続してください）', 'info', 3500);
        }
    };

    // ==========================================
    // 14. チャンネル登録ボタン (watch.html)
    // ==========================================
    window.syncWatchSubscribeBtn = function (videoObj) {
        const btn = document.getElementById('watch-subscribe-btn');
        if (!btn || !videoObj || !videoObj.uploader_id) return;
        const isSelf = typeof currentUser !== 'undefined' && currentUser && Number(currentUser.id) === Number(videoObj.uploader_id);
        if (isSelf) { btn.classList.add('hidden'); return; }
        btn.classList.remove('hidden');
        const sub = Boolean(videoObj.isSubscribed);
        const cnt = Number(videoObj.subscribers || 0);
        btn.dataset.channelId = String(videoObj.uploader_id);
        btn.dataset.subscribed = sub ? '1' : '0';
        btn.innerHTML = sub
            ? `<i class="fas fa-bell text-[#00a8e1]"></i> <span>登録済み${cnt > 0 ? ` (${cnt})` : ''}</span>`
            : `<i class="fas fa-plus"></i> <span>チャンネル登録${cnt > 0 ? ` (${cnt})` : ''}</span>`;
        btn.className = sub
            ? 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 hover:bg-white/15 border border-[#00a8e1]/40 text-[11px] font-bold text-white transition-colors'
            : 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#00a8e1] hover:bg-[#1a98ff] text-[11px] font-black text-black transition-colors';
    };

    window.toggleWatchSubscribe = async function () {
        if (!localStorage.getItem('token')) { window.location.href = '/video/login.html'; return; }
        const btn = document.getElementById('watch-subscribe-btn');
        const cid = btn && btn.dataset.channelId;
        if (!cid) return;
        const res = await fetch(`/video/api/channels/${encodeURIComponent(cid)}/subscribe`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            credentials: 'same-origin'
        });
        if (!res.ok) return;
        const d = await res.json();
        if (typeof currentVideo !== 'undefined' && currentVideo) {
            currentVideo.isSubscribed = Boolean(d.subscribed);
            currentVideo.subscribers = Math.max(0, Number(currentVideo.subscribers || 0) + (d.subscribed ? 1 : -1));
            window.syncWatchSubscribeBtn(currentVideo);
        }
        toast(d.subscribed ? 'チャンネル登録しました（新着通知が届きます）' : 'チャンネル登録を解除しました', d.subscribed ? 'success' : 'info', 2500);
    };

    // ==========================================
    // 15. 強化コメント (人気順/新着順・返信スレッド・高評価・ハート・ピン留め)
    // ==========================================
    window.scCommentSort = 'top';
    window.setCommentSort = function (sort) {
        window.scCommentSort = sort === 'new' ? 'new' : 'top';
        const topBtn = document.getElementById('comment-sort-top');
        const newBtn = document.getElementById('comment-sort-new');
        if (topBtn) topBtn.className = window.scCommentSort === 'top' ? 'px-2.5 py-1 rounded-lg bg-[#00a8e1]/20 text-[#00a8e1] font-bold' : 'px-2.5 py-1 rounded-lg text-gray-400 hover:text-white';
        if (newBtn) newBtn.className = window.scCommentSort === 'new' ? 'px-2.5 py-1 rounded-lg bg-[#00a8e1]/20 text-[#00a8e1] font-bold' : 'px-2.5 py-1 rounded-lg text-gray-400 hover:text-white';
        if (typeof loadComments === 'function') loadComments();
    };

    window.toggleCommentLike = async function (cid) {
        if (!localStorage.getItem('token')) { toast('高評価にはログインが必要です', 'info'); return; }
        await fetch(`/video/api/comments/${cid}/like`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            credentials: 'same-origin'
        });
        if (typeof loadComments === 'function') loadComments();
    };

    window.toggleCommentHeart = async function (cid) {
        if (!localStorage.getItem('token')) return;
        await fetch(`/video/api/comments/${cid}/heart`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            credentials: 'same-origin'
        });
        if (typeof loadComments === 'function') loadComments();
    };

    window.toggleCommentPin = async function (cid) {
        if (!localStorage.getItem('token')) return;
        await fetch(`/video/api/comments/${cid}/pin`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            credentials: 'same-origin'
        });
        if (typeof loadComments === 'function') loadComments();
    };

    window.toggleReplyBox = function (cid) {
        const el = document.getElementById(`reply-box-${cid}`);
        if (!el) return;
        el.classList.toggle('hidden');
        const inp = el.querySelector('input');
        if (!el.classList.contains('hidden') && inp) inp.focus();
    };

    window.submitReplyComment = async function (parentId) {
        if (!localStorage.getItem('token')) { window.location.href = '/video/login.html'; return; }
        const inp = document.getElementById(`reply-input-${parentId}`);
        const content = (inp && inp.value || '').trim();
        if (!content) return;
        const vid = typeof videoId !== 'undefined' ? videoId : '';
        const res = await fetch(`/video/api/videos/${encodeURIComponent(vid)}/comments`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('token')}` },
            credentials: 'same-origin',
            body: JSON.stringify({ content, parent_id: parentId })
        });
        if (res.ok) {
            if (inp) inp.value = '';
            if (typeof loadComments === 'function') loadComments();
        }
    };

    // ==========================================
    // 16. コマ送り (, / .) & ズーム (Z) ショートカット + 定期監視
    // ==========================================
    document.addEventListener('keydown', (e) => {
        const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if ((e.key === ',' || e.key === '.') && typeof player !== 'undefined' && player && player.paused()) {
            e.preventDefault();
            const step = e.key === '.' ? (1 / 30) : -(1 / 30);
            player.currentTime(Math.max(0, (player.currentTime() || 0) + step));
            hud(e.key === '.' ? 'fa-step-forward' : 'fa-step-backward', e.key === '.' ? '+1フレーム' : '-1フレーム');
        } else if (e.key === 'z' || e.key === 'Z') {
            toggleVideoZoomFill();
        }
    });

    // 初期化フック
    window.addEventListener('DOMContentLoaded', () => {
        initHold2xAndPinchZoom();
        updateAmbientUI();
        updateAutoSkipUI();
        applyDialogueBoostNow();
        if (scAmbientEnabled) {
            scAmbientTimer = setInterval(tickAmbientGlow, 280);
        }
        setInterval(() => {
            checkAutoSkipTick();
            updateEndScreenTick();
            checkLiveDvrTick();
        }, 500);
    });
})();
