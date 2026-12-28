/**
 * StreamCast YouTube / yt-dlp 認証・PO Token・Googleログイン UI コンポーネント
 */
(function (global) {
    function esc(v) {
        if (typeof global.scEscapeHtml === 'function') return global.scEscapeHtml(v);
        return String(v ?? '').replace(/[&<>"']/g, s => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[s]));
    }

    function authHeaders(extra = {}) {
        const token = localStorage.getItem('token') || '';
        return Object.assign({ 'Authorization': `Bearer ${token}` }, extra);
    }

    async function apiJson(path, opts = {}) {
        const res = await fetch(`/video${path}`, Object.assign({
            headers: authHeaders(opts.json ? { 'Content-Type': 'application/json' } : {})
        }, opts, opts.json ? { body: JSON.stringify(opts.json) } : {}));
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        return data;
    }

    function badgeHtml(health, label) {
        const map = {
            valid: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
            expiring_soon: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
            expired: 'bg-red-500/15 text-red-300 border-red-500/30',
            bot_rejected: 'bg-red-500/20 text-red-200 border-red-500/40',
            incomplete: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
            error: 'bg-red-500/15 text-red-300 border-red-500/30'
        };
        const cls = map[health] || 'bg-white/10 text-gray-300 border-white/15';
        return `<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border ${cls}">${esc(label || health)}</span>`;
    }

    let modalInitDone = false;
    let framePollTimer = null;
    let activeReloadTargets = new Set();

    function ensureLoginModal() {
        if (modalInitDone && document.getElementById('sc-yt-login-modal')) return;
        modalInitDone = true;
        const wrap = document.createElement('div');
        wrap.id = 'sc-yt-login-modal';
        wrap.className = 'hidden fixed inset-0 z-[100] bg-black/80 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4';
        wrap.innerHTML = `
            <div class="w-full max-w-5xl bg-[#0e1626] border border-[#1f2d47] rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[94vh]">
                <div class="px-4 py-3 bg-black/40 border-b border-white/10 flex flex-wrap items-center justify-between gap-2">
                    <div class="flex items-center gap-2 min-w-0">
                        <i class="fab fa-google text-sky-400"></i>
                        <span class="text-xs sm:text-sm font-bold text-white truncate">サーバー内蔵ブラウザ Google / YouTube ログイン</span>
                        <span id="sc-yt-login-state-badge" class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/10 text-gray-300">接続中...</span>
                    </div>
                    <div class="flex items-center gap-1.5">
                        <button type="button" onclick="YtAuthUI.browserExtractNow()" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold">Cookieを保存</button>
                        <button type="button" onclick="YtAuthUI.closeLoginModal()" class="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-gray-200 text-xs font-bold">閉じる</button>
                    </div>
                </div>
                <div class="px-3 py-2 bg-black/30 border-b border-white/10 flex flex-wrap items-center gap-1.5 text-xs">
                    <button type="button" onclick="YtAuthUI.browserAction({type:'back'})" class="px-2.5 py-1 rounded bg-white/10 hover:bg-white/20 text-gray-200" title="戻る"><i class="fas fa-arrow-left"></i></button>
                    <button type="button" onclick="YtAuthUI.browserAction({type:'reload'})" class="px-2.5 py-1 rounded bg-white/10 hover:bg-white/20 text-gray-200" title="再読み込み"><i class="fas fa-sync-alt"></i></button>
                    <button type="button" onclick="YtAuthUI.browserAction({type:'goto', url:'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2Fsignin%3Faction_handle_signin%3Dtrue'})" class="px-2.5 py-1 rounded bg-sky-500/20 hover:bg-sky-500/30 text-sky-200 font-semibold">Googleログイン</button>
                    <button type="button" onclick="YtAuthUI.browserAction({type:'goto', url:'https://www.youtube.com/'})" class="px-2.5 py-1 rounded bg-red-500/20 hover:bg-red-500/30 text-red-200 font-semibold">YouTube</button>
                    <input id="sc-yt-browser-url" type="text" readonly class="flex-1 min-w-[160px] bg-black/50 border border-white/10 rounded px-2.5 py-1 text-[11px] font-mono text-gray-300">
                </div>
                <div class="flex-1 overflow-auto bg-black flex items-center justify-center p-2 relative">
                    <div class="relative inline-block max-w-full">
                        <img id="sc-yt-browser-frame" tabindex="0" alt="Remote Browser Screen" class="max-w-full max-h-[60vh] object-contain rounded border border-white/15 cursor-pointer select-none outline-none focus:ring-2 focus:ring-sky-500">
                        <div id="sc-yt-browser-loading" class="absolute inset-0 flex items-center justify-center bg-black/70 text-xs text-gray-300">ブラウザを起動しています...</div>
                    </div>
                </div>
                <div class="p-3 bg-black/45 border-t border-white/10 space-y-2">
                    <form onsubmit="YtAuthUI.submitBrowserText(event)" class="flex flex-wrap items-center gap-2">
                        <input id="sc-yt-browser-text" type="text" placeholder="文字を入力して送信（メール・パスワード・確認コード等。画面クリック後に入力）" class="flex-1 min-w-[200px] bg-black/60 border border-white/15 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-[#00a8e1]">
                        <button type="submit" class="px-3.5 py-1.5 rounded-lg bg-[#0ea5e9] hover:bg-[#0284c7] text-white text-xs font-bold">テキスト入力</button>
                        <button type="button" onclick="YtAuthUI.browserAction({type:'key', key:'Enter'})" class="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs font-bold">Enter</button>
                        <button type="button" onclick="YtAuthUI.browserAction({type:'key', key:'Tab'})" class="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-gray-200 text-xs">Tab</button>
                        <button type="button" onclick="YtAuthUI.browserAction({type:'key', key:'Backspace'})" class="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-gray-200 text-xs">BS</button>
                    </form>
                    <p class="text-[11px] text-gray-400">画面をクリックして入力欄を選び、上のボックスから文字入力またはキー操作を行ってください。ログイン後、YouTubeトップ画面へ戻って上部のステータスが「ログイン確定済み」になるまで閉じずにお待ちください。</p>
                </div>
            </div>
        `;
        document.body.appendChild(wrap);

        const img = document.getElementById('sc-yt-browser-frame');
        img.addEventListener('click', (e) => {
            const rect = img.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            const x = Math.round(((e.clientX - rect.left) / rect.width) * 1280);
            const y = Math.round(((e.clientY - rect.top) / rect.height) * 800);
            img.focus();
            YtAuthUI.browserAction({ type: 'click', x, y });
        });
        img.addEventListener('wheel', (e) => {
            e.preventDefault();
            const rect = img.getBoundingClientRect();
            const x = rect.width ? Math.round(((e.clientX - rect.left) / rect.width) * 1280) : 640;
            const y = rect.height ? Math.round(((e.clientY - rect.top) / rect.height) * 800) : 400;
            YtAuthUI.browserAction({ type: 'wheel', x, y, deltaY: e.deltaY });
        }, { passive: false });
        img.addEventListener('keydown', (e) => {
            if (['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(e.key)) {
                e.preventDefault();
                YtAuthUI.browserAction({ type: 'key', key: e.key });
            } else if (e.key === ' ') {
                e.preventDefault();
                YtAuthUI.browserAction({ type: 'key', key: 'Space' });
            } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault();
                YtAuthUI.browserAction({ type: 'text', text: e.key });
            }
        });
    }

    async function refreshAllMounts() {
        for (const fn of Array.from(activeReloadTargets)) {
            try { await fn(); } catch (e) {}
        }
    }

    async function pollFrameOnce() {
        try {
            const f = await apiJson('/api/admin/ytdlp/browser/login/frame');
            const img = document.getElementById('sc-yt-browser-frame');
            const loading = document.getElementById('sc-yt-browser-loading');
            const urlEl = document.getElementById('sc-yt-browser-url');
            const badge = document.getElementById('sc-yt-login-state-badge');
            if (!f.active) return;
            if (f.imageBase64 && img) {
                img.src = f.imageBase64;
                if (loading) loading.classList.add('hidden');
            }
            if (urlEl) urlEl.value = f.url || '';
            if (badge) {
                if (f.loggedIn) {
                    badge.textContent = `ログイン確定済み (${f.cookieCount}件保存済)`;
                    badge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
                } else if (f.partialGoogle || f.onAccountsPage) {
                    badge.textContent = `Google認証手続き中… YouTube画面へ進むまでお待ちください`;
                    badge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/20 text-sky-200 border border-sky-500/40';
                } else {
                    badge.textContent = `未ログイン (${f.cookieCount || 0}件)`;
                    badge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30';
                }
            }
            if (f.savedNow) {
                refreshAllMounts();
            }
        } catch (e) {}
    }

    const YtAuthUI = {
        async openLoginModal() {
            ensureLoginModal();
            const modal = document.getElementById('sc-yt-login-modal');
            const loading = document.getElementById('sc-yt-browser-loading');
            modal.classList.remove('hidden');
            if (loading) {
                loading.classList.remove('hidden');
                loading.textContent = 'ブラウザを起動しています...';
            }
            try {
                await apiJson('/api/admin/ytdlp/browser/login/start', { method: 'POST', json: {} });
                await pollFrameOnce();
                if (framePollTimer) clearInterval(framePollTimer);
                framePollTimer = setInterval(pollFrameOnce, 700);
            } catch (e) {
                if (loading) loading.textContent = '起動失敗: ' + e.message;
                if (typeof uiAlert === 'function') uiAlert('ブラウザ起動に失敗しました: ' + e.message, 'エラー');
            }
        },

        async closeLoginModal() {
            if (framePollTimer) { clearInterval(framePollTimer); framePollTimer = null; }
            const modal = document.getElementById('sc-yt-login-modal');
            if (modal) modal.classList.add('hidden');
            try { await apiJson('/api/admin/ytdlp/browser/login/stop', { method: 'POST', json: {} }); } catch (e) {}
            await refreshAllMounts();
        },

        async browserAction(payload) {
            try {
                await apiJson('/api/admin/ytdlp/browser/login/action', { method: 'POST', json: payload });
                setTimeout(pollFrameOnce, 220);
            } catch (e) {}
        },

        async submitBrowserText(e) {
            if (e) e.preventDefault();
            const inp = document.getElementById('sc-yt-browser-text');
            if (!inp || !inp.value) return;
            const text = inp.value;
            inp.value = '';
            await this.browserAction({ type: 'text', text });
        },

        async browserExtractNow() {
            try {
                const r = await apiJson('/api/admin/ytdlp/browser/login/action', { method: 'POST', json: { type: 'extract' } });
                await refreshAllMounts();
                if (typeof uiAlert === 'function') {
                    await uiAlert(`Cookieを保存しました (${r.cookieCount}件 / ${r.loggedIn ? 'ログイン済み' : '未ログイン'})`, '保存完了');
                }
            } catch (e) {
                if (typeof uiAlert === 'function') await uiAlert(e.message, 'エラー');
            }
        },

        async downloadChromeExtension() {
            try {
                const res = await fetch('/video/api/admin/ytdlp/extension.zip', { headers: authHeaders() });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const blob = await res.blob();
                const a = document.createElement('a');
                a.href = URL.createObjectURL(blob);
                a.download = 'streamcast-cookie-sync.zip';
                document.body.appendChild(a);
                a.click();
                setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
            } catch (e) {
                if (typeof uiAlert === 'function') await uiAlert('拡張機能の取得に失敗しました: ' + e.message, 'エラー');
            }
        },

        mount(containerId, opts = {}) {
            const container = document.getElementById(containerId);
            if (!container) return;
            const compact = Boolean(opts.compact);
            const state = { status: null, pollHandle: null };

            container.innerHTML = `
                <div class="space-y-3">
                    <!-- ステータスカード群 -->
                    <div class="grid grid-cols-1 ${compact ? 'sm:grid-cols-2' : 'md:grid-cols-3'} gap-2.5">
                        <div class="bg-black/40 border border-white/10 rounded-xl p-3 space-y-2">
                            <div class="flex items-center justify-between gap-2">
                                <span class="text-xs font-bold text-white flex items-center gap-1.5">
                                    <i class="fas fa-shield-alt text-sky-400"></i> Cookie不要エンジン (PO Token)
                                </span>
                                <span data-role="pot-badge" class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/10 text-gray-300">確認中</span>
                            </div>
                            <p data-role="pot-desc" class="text-[11px] text-gray-400">Cookie無しでもYouTube Bot判定を回避するトークン生成基盤</p>
                            <div class="flex flex-wrap gap-1.5">
                                <button type="button" data-action="pot-install" class="px-2.5 py-1 rounded-lg bg-[#0ea5e9] hover:bg-[#0284c7] text-white text-[11px] font-bold">導入＆起動</button>
                                <button type="button" data-action="pot-toggle" class="hidden px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-gray-200 text-[11px] font-semibold">起動/停止</button>
                            </div>
                            <pre data-role="pot-logs" class="hidden text-[10px] font-mono bg-black/70 text-gray-300 p-2 rounded max-h-24 overflow-y-auto whitespace-pre-wrap"></pre>
                        </div>

                        <div class="bg-black/40 border border-white/10 rounded-xl p-3 space-y-2">
                            <div class="flex items-center justify-between gap-2">
                                <span class="text-xs font-bold text-white flex items-center gap-1.5">
                                    <i class="fab fa-google text-amber-400"></i> Googleアカウント連携
                                </span>
                                <span data-role="browser-badge" class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/10 text-gray-300">確認中</span>
                            </div>
                            <p data-role="browser-desc" class="text-[11px] text-gray-400">ログインセッションをサーバーで保持しCookieを自動更新します</p>
                            <div class="flex flex-wrap gap-1.5">
                                <button type="button" data-action="browser-install" class="hidden px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 text-[11px] font-bold">ブラウザ導入</button>
                                <button type="button" data-action="browser-login" class="px-2.5 py-1 rounded-lg bg-[#0ea5e9] hover:bg-[#0284c7] text-white text-[11px] font-bold">Googleでログイン</button>
                                <button type="button" data-action="browser-refresh" class="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-gray-200 text-[11px] font-semibold">今すぐ更新</button>
                            </div>
                            <pre data-role="browser-logs" class="hidden text-[10px] font-mono bg-black/70 text-gray-300 p-2 rounded max-h-24 overflow-y-auto whitespace-pre-wrap"></pre>
                        </div>

                        <div class="bg-black/40 border border-white/10 rounded-xl p-3 space-y-2 ${compact ? 'sm:col-span-2' : ''}">
                            <div class="flex items-center justify-between gap-2">
                                <span class="text-xs font-bold text-white flex items-center gap-1.5">
                                    <i class="fab fa-chrome text-emerald-400"></i> PC Chrome ワンクリック同期
                                </span>
                                <span data-role="ytdlp-ver" class="text-[10px] font-mono text-gray-400">yt-dlp --</span>
                            </div>
                            <p class="text-[11px] text-gray-400">拡張機能内でStreamCast管理者ログイン＆30分毎の自動同期に対応（v1.1・再DLで更新）。</p>
                            <div class="flex flex-wrap gap-1.5">
                                <button type="button" data-action="dl-ext" class="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold"><i class="fas fa-download mr-1"></i>Chrome拡張 (.zip)</button>
                                <button type="button" data-action="test-yt" class="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-semibold">疎通テスト</button>
                                <button type="button" data-action="update-ytdlp" class="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-gray-200 text-[11px]">yt-dlp更新</button>
                            </div>
                        </div>
                    </div>

                    ${compact ? '' : `
                    <!-- 詳細運用設定 -->
                    <div class="bg-black/35 border border-white/10 rounded-xl p-3.5 space-y-2.5">
                        <div class="text-xs font-bold text-white">自動維持・フォールバック設定</div>
                        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs text-gray-300">
                            <label class="flex items-center gap-2 cursor-pointer">
                                <input type="checkbox" data-cfg="potAutoStart" class="rounded bg-black/50 border-white/20">
                                <span>PO Tokenサーバーを自動起動</span>
                            </label>
                            <label class="flex items-center gap-2 cursor-pointer">
                                <input type="checkbox" data-cfg="autoKeepAliveEnabled" class="rounded bg-black/50 border-white/20">
                                <span>ログインCookieを自動延命</span>
                            </label>
                            <div class="flex items-center gap-2">
                                <span>更新間隔:</span>
                                <input type="number" min="1" max="24" data-cfg="keepAliveIntervalHours" class="w-14 bg-black/50 border border-white/15 rounded px-2 py-1 text-white text-center">
                                <span>時間</span>
                            </div>
                        </div>
                        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
                            <div class="flex items-center gap-2 text-[11px] text-gray-400">
                                <span>同期トークン: <code data-role="sync-tok-preview" class="text-gray-200">--</code></span>
                                <button type="button" data-action="rotate-token" class="text-sky-400 hover:underline">再発行</button>
                            </div>
                            <button type="button" data-action="save-cfg" class="px-3.5 py-1.5 rounded-lg bg-[#0ea5e9] hover:bg-[#0284c7] text-white text-xs font-bold">設定を保存</button>
                        </div>
                    </div>
                    `}

                    <!-- 疎通テスト結果 -->
                    <div data-role="test-result" class="hidden text-[11px] p-2.5 rounded-lg border"></div>

                    <!-- Cookie 一覧 & 手動登録折りたたみ -->
                    <div class="space-y-2">
                        <div class="flex items-center justify-between">
                            <span class="text-xs font-bold text-gray-300">登録済み Cookie 状態</span>
                            <button type="button" data-action="toggle-manual" class="text-[11px] text-sky-400 hover:underline">手動貼り付け / ファイル追加</button>
                        </div>
                        <div data-role="cookie-list" class="space-y-1.5 text-[11px]">読み込み中...</div>
                    </div>

                    <div data-role="manual-box" class="hidden bg-black/45 border border-white/10 rounded-xl p-3 space-y-2">
                        <p class="text-[11px] text-gray-400">YouTube 以外のサイト（ABEMA・ニコニコ・X等）や手動ファイル登録用（Netscape .txt / JSON）</p>
                        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                            <input data-role="cookie-name" type="text" placeholder="保存名 (例: cookies.txt)" class="bg-black/60 border border-white/15 rounded px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-[#00a8e1]">
                            <input data-role="cookie-file" type="file" accept=".txt,.json,text/plain,application/json" class="sm:col-span-2 text-[11px] text-gray-400 file:mr-2 file:py-1 file:px-2.5 file:rounded file:border-0 file:bg-white/10 file:text-gray-200 cursor-pointer">
                        </div>
                        <textarea data-role="cookie-content" rows="3" placeholder="# Netscape HTTP Cookie File... または JSON" class="w-full bg-black/60 border border-white/15 rounded p-2 text-[11px] font-mono text-gray-200 focus:outline-none focus:border-[#00a8e1]"></textarea>
                        <button type="button" data-action="save-manual" class="bg-[#0ea5e9] hover:bg-[#0284c7] text-white text-xs font-semibold px-3.5 py-1.5 rounded-lg">Cookieを保存</button>
                    </div>
                </div>
            `;

            const q = (sel) => container.querySelector(sel);

            async function load() {
                try {
                    const st = await apiJson('/api/admin/ytdlp/status');
                    state.status = st;

                    const potBadge = q('[data-role="pot-badge"]');
                    const potDesc = q('[data-role="pot-desc"]');
                    const btnPotInstall = q('[data-action="pot-install"]');
                    const btnPotToggle = q('[data-action="pot-toggle"]');
                    const potLogs = q('[data-role="pot-logs"]');
                    const pot = st.potProvider || {};

                    if (pot.installState && pot.installState.installing) {
                        potBadge.textContent = '構築中...';
                        potBadge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/20 text-sky-300';
                        potLogs.classList.remove('hidden');
                        potLogs.textContent = (pot.installState.logs || []).slice(-10).join('\n');
                        btnPotInstall.disabled = true;
                        schedulePoll();
                    } else if (pot.healthy) {
                        potBadge.textContent = `稼働中 (${pot.runtime || 'http'})`;
                        potBadge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300';
                        potDesc.textContent = `PO Token サーバー正常 (${pot.url})`;
                        btnPotInstall.textContent = '再導入';
                        btnPotInstall.disabled = false;
                        btnPotToggle.classList.remove('hidden');
                        btnPotToggle.textContent = '停止';
                        if (pot.installState && pot.installState.step === 'failed') {
                            potLogs.classList.remove('hidden');
                            potLogs.textContent = (pot.installState.logs || []).slice(-8).join('\n');
                        } else {
                            potLogs.classList.add('hidden');
                        }
                    } else if (pot.serverInstalled && pot.pluginInstalled) {
                        potBadge.textContent = '停止中';
                        potBadge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300';
                        potDesc.textContent = pot.lastError ? `停止: ${pot.lastError}` : '導入済みです。起動するとCookie無し取得が強化されます。';
                        btnPotInstall.textContent = '再導入';
                        btnPotInstall.disabled = false;
                        btnPotToggle.classList.remove('hidden');
                        btnPotToggle.textContent = '起動する';
                    } else {
                        potBadge.textContent = '未導入';
                        potBadge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/10 text-gray-300';
                        btnPotInstall.textContent = '導入＆起動';
                        btnPotInstall.disabled = false;
                        btnPotToggle.classList.add('hidden');
                        if (pot.installState && pot.installState.step === 'failed') {
                            potLogs.classList.remove('hidden');
                            potLogs.textContent = (pot.installState.logs || []).slice(-10).join('\n');
                        }
                    }

                    const gb = st.googleBrowser || {};
                    const bBadge = q('[data-role="browser-badge"]');
                    const bDesc = q('[data-role="browser-desc"]');
                    const btnBInstall = q('[data-action="browser-install"]');
                    const btnBLogin = q('[data-action="browser-login"]');
                    const btnBRefresh = q('[data-action="browser-refresh"]');
                    const bLogs = q('[data-role="browser-logs"]');

                    if (gb.installState && gb.installState.installing) {
                        bBadge.textContent = 'ブラウザ導入中...';
                        bBadge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/20 text-sky-300';
                        bLogs.classList.remove('hidden');
                        bLogs.textContent = (gb.installState.logs || []).slice(-10).join('\n');
                        btnBInstall.classList.add('hidden');
                        schedulePoll();
                    } else if (!gb.browserAvailable) {
                        bBadge.textContent = 'ブラウザ未導入';
                        bBadge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-300';
                        bDesc.textContent = 'サーバー内ログインには先に Chromium の自動導入（1回のみ）が必要です。';
                        btnBInstall.classList.remove('hidden');
                        btnBLogin.classList.add('hidden');
                        btnBRefresh.classList.add('hidden');
                        if (gb.installState && gb.installState.step === 'failed') {
                            bLogs.classList.remove('hidden');
                            bLogs.textContent = (gb.installState.logs || []).slice(-10).join('\n');
                        }
                    } else {
                        bLogs.classList.add('hidden');
                        btnBInstall.classList.add('hidden');
                        btnBLogin.classList.remove('hidden');
                        btnBRefresh.classList.remove('hidden');
                        if (gb.lastKeepAliveOk === true) {
                            bBadge.textContent = '連携済み';
                            bBadge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300';
                            bDesc.textContent = `${gb.lastKeepAliveMessage || '自動更新有効'} (${gb.lastKeepAliveAt ? new Date(gb.lastKeepAliveAt).toLocaleString() : ''})`;
                        } else if (gb.profileExists) {
                            bBadge.textContent = 'プロファイルあり';
                            bBadge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/20 text-sky-300';
                            bDesc.textContent = gb.lastKeepAliveMessage || '「Googleでログイン」または「今すぐ更新」で同期できます。';
                        } else {
                            bBadge.textContent = '未ログイン';
                            bBadge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/10 text-gray-300';
                            bDesc.textContent = '一度Googleにログインすると以降のCookie再取得が不要になります。';
                        }
                    }

                    const ytdlpVerEl = q('[data-role="ytdlp-ver"]');
                    if (ytdlpVerEl) ytdlpVerEl.textContent = `yt-dlp ${st.ytdlpVersion || ''}`;

                    const syncPrev = q('[data-role="sync-tok-preview"]');
                    if (syncPrev) syncPrev.textContent = st.syncTokenPreview || '--';

                    if (!compact && st.config) {
                        const cPot = q('[data-cfg="potAutoStart"]');
                        const cKeep = q('[data-cfg="autoKeepAliveEnabled"]');
                        const cInt = q('[data-cfg="keepAliveIntervalHours"]');
                        if (cPot) cPot.checked = st.config.potAutoStart !== false;
                        if (cKeep) cKeep.checked = st.config.autoKeepAliveEnabled !== false;
                        if (cInt) cInt.value = st.config.keepAliveIntervalHours || 3;
                    }

                    const listEl = q('[data-role="cookie-list"]');
                    const files = st.cookies || [];
                    if (files.length === 0) {
                        listEl.innerHTML = '<div class="text-gray-500">登録済み Cookie はありません（PO Token 有効時は Cookie 無しでも取得できます）</div>';
                    } else {
                        listEl.innerHTML = files.map(f => {
                            const kb = f.size ? `${Math.max(1, Math.round(f.size / 1024))}KB` : '0KB';
                            const age = f.ageHours !== undefined ? `${f.ageHours}h前` : '';
                            const domStr = (f.domains || []).slice(0, 3).join(', ') || 'all';
                            const scopeLabel = f.scope === 'root' ? ' [ルート]' : '';
                            return `
                                <div class="flex flex-wrap items-center justify-between gap-2 bg-black/40 px-2.5 py-2 rounded-lg border border-white/10">
                                    <div class="min-w-0 flex-1 space-y-0.5">
                                        <div class="flex flex-wrap items-center gap-1.5">
                                            <span class="font-semibold text-white truncate">${esc(f.name)}${scopeLabel}</span>
                                            ${badgeHtml(f.health, f.statusLabel)}
                                            <span class="text-gray-400 font-mono">${esc(kb)} ${age ? '・' + esc(age) : ''}</span>
                                        </div>
                                        <div class="text-[10px] text-gray-400 truncate">${esc(domStr)}${f.authCookieCount ? ` (認証Cookie ${f.authCookieCount}件)` : ''}</div>
                                    </div>
                                    <button type="button" data-del-name="${encodeURIComponent(f.name)}" data-del-scope="${encodeURIComponent(f.scope || 'dir')}" class="shrink-0 text-red-400 hover:text-red-300 px-2 py-1 rounded hover:bg-red-500/10 text-[11px]">削除</button>
                                </div>
                            `;
                        }).join('');
                    }
                } catch (e) {
                    const listEl = q('[data-role="cookie-list"]');
                    if (listEl) listEl.innerHTML = `<span class="text-red-400">読込失敗: ${esc(e.message)}</span>`;
                }
            }

            function schedulePoll() {
                if (state.pollHandle) return;
                state.pollHandle = setTimeout(() => {
                    state.pollHandle = null;
                    load();
                }, 2500);
            }

            container.addEventListener('click', async (ev) => {
                const delBtn = ev.target.closest('[data-del-name]');
                if (delBtn) {
                    const name = decodeURIComponent(delBtn.getAttribute('data-del-name'));
                    const scope = decodeURIComponent(delBtn.getAttribute('data-del-scope') || 'dir');
                    if (typeof uiConfirm === 'function' && !(await uiConfirm(`${name} を削除しますか？`, 'Cookie削除', { danger: true, confirmText: '削除する' }))) return;
                    try {
                        await apiJson(`/api/admin/cookies/${encodeURIComponent(name)}?scope=${encodeURIComponent(scope)}`, { method: 'DELETE' });
                        await refreshAllMounts();
                    } catch (e) { if (typeof uiAlert === 'function') uiAlert(e.message, '削除エラー'); }
                    return;
                }

                const actBtn = ev.target.closest('[data-action]');
                if (!actBtn) return;
                const action = actBtn.getAttribute('data-action');
                if (action === 'pot-install') {
                    actBtn.disabled = true;
                    try {
                        await apiJson('/api/admin/ytdlp/pot/install', { method: 'POST', json: {} });
                        await load();
                    } catch (e) { if (typeof uiAlert === 'function') uiAlert(e.message, 'エラー'); }
                } else if (action === 'pot-toggle') {
                    const running = state.status && state.status.potProvider && state.status.potProvider.healthy;
                    await apiJson(running ? '/api/admin/ytdlp/pot/stop' : '/api/admin/ytdlp/pot/start', { method: 'POST', json: {} });
                    await load();
                } else if (action === 'browser-install') {
                    actBtn.disabled = true;
                    try {
                        await apiJson('/api/admin/ytdlp/browser/install', { method: 'POST', json: {} });
                        await load();
                    } catch (e) { if (typeof uiAlert === 'function') uiAlert(e.message, 'エラー'); }
                } else if (action === 'browser-login') {
                    YtAuthUI.openLoginModal();
                } else if (action === 'browser-refresh') {
                    actBtn.disabled = true;
                    const orig = actBtn.textContent;
                    actBtn.textContent = '更新中...';
                    try {
                        const r = await apiJson('/api/admin/ytdlp/browser/refresh', { method: 'POST', json: {} });
                        await load();
                        if (!r.ok && typeof uiAlert === 'function') uiAlert(r.error || '更新に失敗しました', '更新エラー');
                    } catch (e) {
                        if (typeof uiAlert === 'function') uiAlert(e.message, 'エラー');
                    } finally {
                        actBtn.disabled = false;
                        actBtn.textContent = orig;
                    }
                } else if (action === 'dl-ext') {
                    YtAuthUI.downloadChromeExtension();
                } else if (action === 'update-ytdlp') {
                    actBtn.disabled = true;
                    const orig = actBtn.textContent;
                    actBtn.textContent = '更新中...';
                    try {
                        const r = await apiJson('/api/admin/ytdlp/update-ytdlp', { method: 'POST', json: {} });
                        await load();
                        if (typeof uiAlert === 'function') uiAlert(r.ok ? `yt-dlp を ${r.version} に更新しました` : (r.error || '更新失敗'), 'yt-dlp 更新');
                    } catch (e) {
                        if (typeof uiAlert === 'function') uiAlert(e.message, 'エラー');
                    } finally {
                        actBtn.disabled = false;
                        actBtn.textContent = orig;
                    }
                } else if (action === 'test-yt') {
                    const resBox = q('[data-role="test-result"]');
                    actBtn.disabled = true;
                    const orig = actBtn.textContent;
                    actBtn.textContent = 'テスト中...';
                    resBox.className = 'text-[11px] p-2.5 rounded-lg border bg-black/40 border-white/15 text-gray-300';
                    resBox.textContent = 'YouTube 取得テストを実行しています...';
                    try {
                        const r = await apiJson('/api/admin/ytdlp/test', { method: 'POST', json: {} });
                        if (r.ok) {
                            resBox.className = 'text-[11px] p-2.5 rounded-lg border bg-emerald-500/15 border-emerald-500/30 text-emerald-200';
                            resBox.textContent = `${r.message}${r.potProbe && r.potProbe.ok ? ' [PO Token正常生成]' : (r.potActive ? ' [PO Token有効]' : '')}${r.title ? ` (${r.title})` : ''}`;
                        } else {
                            resBox.className = 'text-[11px] p-2.5 rounded-lg border bg-amber-500/15 border-amber-500/30 text-amber-200 whitespace-pre-wrap';
                            const dbgParts = [];
                            if (Array.isArray(r.debugLines) && r.debugLines.length > 0) {
                                dbgParts.push('--- yt-dlp ログ ---\n' + r.debugLines.slice(-10).join('\n'));
                            }
                            if (Array.isArray(r.authClientDebug) && r.authClientDebug.length > 0) {
                                r.authClientDebug.forEach(a => {
                                    if (a && Array.isArray(a.lines) && a.lines.length > 0) {
                                        dbgParts.push(`--- client=${a.client} ---\n` + a.lines.join('\n'));
                                    }
                                });
                            }
                            resBox.textContent = `${r.potProbe && r.potProbe.ok ? '[PO Token正常] ' : ''}${r.error || 'テスト失敗'}${dbgParts.length ? '\n\n' + dbgParts.join('\n') : ''}`;
                        }
                    } catch (e) {
                        resBox.className = 'text-[11px] p-2.5 rounded-lg border bg-red-500/15 border-red-500/30 text-red-200';
                        resBox.textContent = 'テスト実行エラー: ' + e.message;
                    } finally {
                        actBtn.disabled = false;
                        actBtn.textContent = orig;
                    }
                    await load();
                } else if (action === 'toggle-manual') {
                    q('[data-role="manual-box"]').classList.toggle('hidden');
                } else if (action === 'save-manual') {
                    const name = (q('[data-role="cookie-name"]').value || '').trim() || 'site_cookies.txt';
                    const content = q('[data-role="cookie-content"]').value;
                    if (!content || !content.trim()) {
                        if (typeof uiAlert === 'function') uiAlert('Cookie のファイルまたは内容を入力してください');
                        return;
                    }
                    actBtn.disabled = true;
                    try {
                        const d = await apiJson('/api/admin/cookies', { method: 'POST', json: { name, content } });
                        q('[data-role="cookie-name"]').value = '';
                        q('[data-role="cookie-content"]').value = '';
                        await refreshAllMounts();
                        if (typeof uiAlert === 'function') uiAlert(d.message || '保存しました', '保存完了');
                    } catch (e) {
                        if (typeof uiAlert === 'function') uiAlert(e.message, '保存エラー');
                    } finally {
                        actBtn.disabled = false;
                    }
                } else if (action === 'save-cfg') {
                    try {
                        await apiJson('/api/admin/ytdlp/config', {
                            method: 'POST',
                            json: {
                                potAutoStart: q('[data-cfg="potAutoStart"]').checked,
                                autoKeepAliveEnabled: q('[data-cfg="autoKeepAliveEnabled"]').checked,
                                keepAliveIntervalHours: Number(q('[data-cfg="keepAliveIntervalHours"]').value) || 3
                            }
                        });
                        if (typeof uiAlert === 'function') uiAlert('設定を保存しました', '完了');
                    } catch (e) {
                        if (typeof uiAlert === 'function') uiAlert(e.message, 'エラー');
                    }
                } else if (action === 'rotate-token') {
                    if (typeof uiConfirm === 'function' && !(await uiConfirm('拡張機能用の同期トークンを再発行しますか？（再発行後は拡張機能の再DLが必要です）', 'トークン再発行', { danger: true }))) return;
                    try {
                        await apiJson('/api/admin/ytdlp/sync-token/rotate', { method: 'POST', json: {} });
                        await load();
                    } catch (e) {}
                }
            });

            const fileInput = q('[data-role="cookie-file"]');
            if (fileInput) {
                fileInput.addEventListener('change', () => {
                    const f = fileInput.files && fileInput.files[0];
                    if (!f) return;
                    q('[data-role="cookie-name"]').value = f.name.replace(/\.json$/i, '.txt');
                    const reader = new FileReader();
                    reader.onload = () => { q('[data-role="cookie-content"]').value = String(reader.result || ''); };
                    reader.readAsText(f);
                });
            }

            activeReloadTargets.add(load);
            load();
            return { reload: load };
        }
    };

    global.YtAuthUI = YtAuthUI;
})(window);
