// StreamCast 共通セキュリティ・高速化・検索サジェスト・マルチプロフィール・TVリモコン操作ヘルパー
(function () {
    function escapeHtml(str) {
        return String(str === null || str === undefined ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function scSafeRedirectUrl(redir, fallback = '/video/') {
        if (!redir || typeof redir !== 'string') return fallback;
        const trimmed = redir.trim();
        if (!trimmed || trimmed.includes('\\') || /^\/\//.test(trimmed)) return fallback;
        try {
            const u = new URL(trimmed, window.location.origin);
            if (u.origin !== window.location.origin) return fallback;
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return fallback;
            if (!u.pathname.startsWith('/video/')) return fallback;
            return u.pathname + u.search + u.hash;
        } catch (e) {
            return fallback;
        }
    }

    function scSafePathPart(val) {
        return encodeURIComponent(String(val === null || val === undefined ? '' : val));
    }

    // サイトブランディング設定 (/video/api/site-config) をタイトル・アイコンに軽量反映
    (function applySiteBranding() {
        try {
            const apply = (cfg) => {
                if (!cfg || !cfg.siteName) return;
                window.__scSiteConfig = cfg;
                if (cfg.siteName !== 'StreamCast' && document.title && document.title.includes('StreamCast')) {
                    document.title = document.title.replace(/StreamCast/g, cfg.siteName);
                }
                if (cfg.iconVersion > 0) {
                    const q = `?v=${cfg.iconVersion}`;
                    document.querySelectorAll('link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]').forEach((lnk) => {
                        const href = lnk.getAttribute('href') || '';
                        if (href.startsWith('/video/') && !href.includes('?v=')) lnk.setAttribute('href', href + q);
                    });
                }
            };
            const cached = sessionStorage.getItem('sc_site_config_v1');
            if (cached) {
                try { apply(JSON.parse(cached)); } catch (e) {}
            }
            fetch('/video/api/site-config', { cache: 'no-cache' })
                .then(r => r.ok ? r.json() : null)
                .then(cfg => {
                    if (!cfg) return;
                    try { sessionStorage.setItem('sc_site_config_v1', JSON.stringify(cfg)); } catch (e) {}
                    apply(cfg);
                })
                .catch(() => {});
        } catch (e) {}
    })();

    // 同一オリジンAPI向け fetch ラッパー: HttpOnly Cookie を常に自動送信し、ダミーBearerを除外
    (function wrapSameOriginFetch() {
        if (window.__scFetchWrapped || typeof window.fetch !== 'function') return;
        window.__scFetchWrapped = true;
        const origFetch = window.fetch.bind(window);
        window.fetch = function (input, init) {
            try {
                const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                const parsed = new URL(urlStr, window.location.href);
                if (parsed.origin === window.location.origin && parsed.pathname.startsWith('/video/')) {
                    const nextInit = init ? { ...init } : {};
                    if (!nextInit.credentials) nextInit.credentials = 'same-origin';
                    if (nextInit.headers) {
                        const hdrs = new Headers(nextInit.headers);
                        const auth = hdrs.get('Authorization') || '';
                        if (auth === 'Bearer cookie-session' || auth === 'Bearer cookie' || auth === 'Bearer null' || auth === 'Bearer undefined') {
                            hdrs.delete('Authorization');
                        }
                        nextInit.headers = hdrs;
                    }
                    return origFetch(input, nextInit);
                }
            } catch (e) {}
            return origFetch(input, init);
        };
    })();

    // 旧バージョンの localStorage JWT (eyJ...) が残っていれば HttpOnly Cookie へ自動移行して即削除
    (function migrateLegacyJwtFromLocalStorage() {
        try {
            const stored = localStorage.getItem('token');
            if (stored && stored.startsWith('eyJ') && stored.split('.').length === 3) {
                fetch('/video/api/auth/session-sync', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Authorization': `Bearer ${stored}` }
                }).then(r => {
                    if (r.ok) localStorage.setItem('token', 'cookie-session');
                    else if (r.status === 401) localStorage.removeItem('token');
                }).catch(() => {});
            }
        } catch (e) {}
    })();

    function getCardThumbUrl(videoId, thumbFile) {
        if (videoId && typeof videoId === 'object') {
            thumbFile = thumbFile || videoId.thumbnail;
            videoId = videoId.id;
        }
        if (!videoId) return '/video/default_thumb.jpg';
        const tf = String(thumbFile || '').trim();
        if (tf && tf !== 'thumbnail.jpg' && tf !== 'thumb/poster/thumbnail.jpg' && tf !== 'default_thumb.jpg') {
            return `/video/stream/${encodeURIComponent(videoId)}/${encodeURIComponent(tf)}`;
        }
        const base = `/video/stream/${encodeURIComponent(videoId)}/thumb_sm.webp`;
        return tf ? `${base}?v=${encodeURIComponent(tf)}` : base;
    }

    function getMaxRatingPref() {
        return localStorage.getItem('sc_max_rating') || 'all';
    }

    function setMaxRatingPref(val) {
        localStorage.setItem('sc_max_rating', val || 'all');
    }

    function getActiveProfile() {
        try {
            const raw = localStorage.getItem('sc_active_profile');
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    function setActiveProfile(prof) {
        if (!prof) {
            localStorage.removeItem('sc_active_profile');
            return;
        }
        localStorage.setItem('sc_active_profile', JSON.stringify(prof));
        if (prof.max_rating) setMaxRatingPref(prof.max_rating);
    }

    async function scLogout() {
        try {
            await fetch('/video/api/logout', { method: 'POST', credentials: 'same-origin' });
        } catch (e) {}
        localStorage.removeItem('token');
        localStorage.removeItem('user');
        localStorage.removeItem('sc_active_profile');
        try { sessionStorage.removeItem('sc_mini_player_state_v1'); } catch (e) {}
        try {
            if (window.parent && window.parent !== window && window.parent.__scWatchShell) {
                window.parent.__scWatchShell.breakOut('/video/');
                return;
            }
        } catch (e) {}
        window.location.href = '/video/';
    }

    // FTS5 リアルタイム検索サジェストを任意の入力欄へアタッチ
    function attachSearchAutocomplete(inputId) {
        const input = document.getElementById(inputId);
        if (!input || input.dataset.scSuggestBound) return;
        input.dataset.scSuggestBound = '1';

        const parent = input.parentElement;
        if (parent && getComputedStyle(parent).position === 'static') {
            parent.style.position = 'relative';
        }
        const box = document.createElement('div');
        box.className = 'hidden absolute left-0 right-0 top-full mt-1.5 bg-[#121826]/98 border border-white/15 rounded-xl shadow-2xl overflow-hidden z-[90] backdrop-blur-xl';
        (parent || document.body).appendChild(box);

        let timer = null;
        const hide = () => box.classList.add('hidden');

        input.addEventListener('input', () => {
            const q = input.value.trim();
            if (timer) clearTimeout(timer);
            if (q.length < 1) { hide(); return; }
            timer = setTimeout(async () => {
                try {
                    const maxR = encodeURIComponent(getMaxRatingPref());
                    const res = await fetch(`/video/api/search/suggest?q=${encodeURIComponent(q)}&maxRating=${maxR}`);
                    if (!res.ok) return hide();
                    const items = await res.json();
                    if (!Array.isArray(items) || items.length === 0) return hide();
                    box.innerHTML = items.map(v => `
                        <a href="/video/watch.html?id=${encodeURIComponent(v.id)}" class="flex items-center gap-2.5 px-3 py-2 hover:bg-white/10 transition-colors border-b border-white/5 last:border-b-0">
                            <img src="${getCardThumbUrl(v.id, v.thumbnail)}" loading="lazy" decoding="async" onerror="this.src='/video/default_thumb.jpg'" class="w-12 aspect-video rounded object-cover bg-black shrink-0">
                            <div class="min-w-0 flex-1">
                                <div class="text-xs font-bold text-white truncate">${escapeHtml(v.title)}</div>
                                <div class="text-[10px] text-gray-400">${escapeHtml(v.category || 'movie')} • ${(v.views || 0).toLocaleString()}回</div>
                            </div>
                        </a>
                    `).join('');
                    box.classList.remove('hidden');
                } catch (e) { hide(); }
            }, 180);
        });

        document.addEventListener('click', (e) => {
            if (!box.contains(e.target) && e.target !== input) hide();
        });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') hide();
        });
    }

    // マルチプロフィール切替・編集・PIN保護モーダル (履歴・マイリスト・おすすめ・年齢制限を完全分離)
    async function openProfileSwitcherModal(onSwitched) {
        const token = localStorage.getItem('token');
        if (!token) {
            window.location.href = '/video/login.html';
            return;
        }
        const headers = { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' };
        const existing = document.getElementById('sc-profile-switcher-modal');
        if (existing) existing.remove();

        const COLORS = ['#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#ef4444'];
        const modal = document.createElement('div');
        modal.id = 'sc-profile-switcher-modal';
        modal.className = 'fixed inset-0 z-[10050] bg-black/85 backdrop-blur-md flex items-center justify-center p-4';
        modal.innerHTML = `
            <div class="bg-[#151820] border border-white/15 rounded-2xl w-full max-w-xl p-6 shadow-2xl text-white max-h-[90vh] overflow-y-auto">
                <div class="flex items-center justify-between mb-1">
                    <h3 class="text-lg font-bold flex items-center gap-2"><i class="fas fa-users text-sky-400"></i> 視聴プロフィール切替</h3>
                    <button id="sc-prof-close" class="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center"><i class="fas fa-times"></i></button>
                </div>
                <p class="text-[11px] text-gray-400 mb-4">履歴・マイリスト・年齢制限をプロフィールごとに分けて管理できます。</p>

                <div id="sc-prof-grid" class="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-4">
                    <div class="col-span-full text-center text-sm text-gray-400 py-6">読み込み中...</div>
                </div>

                <!-- PIN解除ボックス -->
                <div id="sc-prof-pin-box" class="hidden mb-4 bg-black/45 border border-amber-500/35 rounded-xl p-3.5">
                    <p class="text-xs text-amber-300 font-bold mb-2"><i class="fas fa-lock mr-1"></i> <span id="sc-prof-pin-label"></span> へ切り替えるには4桁PINを入力</p>
                    <div class="flex gap-2">
                        <input id="sc-prof-pin-input" type="password" inputmode="numeric" maxlength="4" placeholder="0000" class="flex-1 bg-black/60 border border-white/15 rounded-lg px-3 py-2 text-sm text-white tracking-widest text-center font-mono">
                        <button id="sc-prof-pin-submit" class="px-4 py-2 bg-sky-500 hover:bg-sky-400 text-black font-bold rounded-lg text-sm">解除</button>
                    </div>
                    <p id="sc-prof-pin-err" class="text-xs text-red-400 mt-1.5 hidden"></p>
                </div>

                <!-- プロフィール編集・PIN設定ボックス -->
                <div id="sc-prof-edit-box" class="hidden mb-4 bg-black/45 border border-sky-500/35 rounded-xl p-4 space-y-3 text-xs">
                    <div class="flex items-center justify-between">
                        <span class="font-bold text-sky-300"><i class="fas fa-pen mr-1"></i> プロフィール編集・PINロック設定</span>
                        <button type="button" id="sc-prof-edit-cancel" class="text-gray-400 hover:text-white"><i class="fas fa-times"></i></button>
                    </div>
                    <input type="hidden" id="sc-prof-edit-id">
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input id="sc-prof-edit-name" type="text" maxlength="24" placeholder="プロフィール名" class="bg-black/60 border border-white/15 rounded-lg px-3 py-2 text-white">
                        <select id="sc-prof-edit-rating" class="bg-black/60 border border-white/15 rounded-lg px-3 py-2 text-white">
                            <option value="all">年齢制限なし</option>
                            <option value="G">全年齢</option>
                            <option value="PG12">PG12 以下</option>
                            <option value="R15">R15+ 以下</option>
                        </select>
                    </div>
                    <div class="flex items-center gap-2 flex-wrap">
                        <span class="text-gray-400">カラー:</span>
                        <div id="sc-prof-edit-colors" class="flex gap-1.5">
                            ${COLORS.map(c => `<button type="button" data-pick-color="${c}" class="w-6 h-6 rounded-full border-2 border-transparent hover:scale-110 transition-transform" style="background:${c}"></button>`).join('')}
                        </div>
                        <label class="ml-auto flex items-center gap-1.5 cursor-pointer text-gray-300">
                            <input id="sc-prof-edit-kids" type="checkbox" class="accent-emerald-500"> キッズ向け
                        </label>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input id="sc-prof-edit-pin" type="password" inputmode="numeric" maxlength="4" placeholder="新しい4桁PIN" class="bg-black/60 border border-white/15 rounded-lg px-3 py-2 text-white font-mono">
                        <label class="flex items-center gap-1.5 cursor-pointer text-gray-300 px-1">
                            <input id="sc-prof-edit-clearpin" type="checkbox" class="accent-red-500"> PINロックを解除
                        </label>
                    </div>
                    <div class="flex justify-end gap-2">
                        <button type="button" id="sc-prof-edit-save" class="px-4 py-1.5 bg-[#0ea5e9] hover:bg-[#0284c7] text-white font-bold rounded-lg">保存</button>
                    </div>
                </div>

                <!-- 新規追加 -->
                <details class="border-t border-white/10 pt-3.5">
                    <summary class="text-xs font-bold text-sky-400 cursor-pointer select-none"><i class="fas fa-plus-circle mr-1"></i> プロフィールを追加</summary>
                    <div class="mt-3 space-y-2.5 text-xs">
                        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <input id="sc-prof-new-name" type="text" maxlength="24" placeholder="プロフィール名" class="bg-black/50 border border-white/15 rounded-lg px-3 py-2 text-white">
                            <select id="sc-prof-new-rating" class="bg-black/50 border border-white/15 rounded-lg px-3 py-2 text-white">
                                <option value="all">年齢制限なし</option>
                                <option value="G">全年齢</option>
                                <option value="PG12">PG12 以下</option>
                                <option value="R15">R15+ 以下</option>
                            </select>
                        </div>
                        <div class="flex flex-wrap items-center gap-3 text-gray-300">
                            <label class="flex items-center gap-1.5 cursor-pointer">
                                <input id="sc-prof-new-kids" type="checkbox" class="accent-emerald-500"> キッズ向け
                            </label>
                            <input id="sc-prof-new-pin" type="password" inputmode="numeric" maxlength="4" placeholder="4桁PIN" class="bg-black/50 border border-white/15 rounded-lg px-2.5 py-1.5 text-white font-mono w-36">
                            <button id="sc-prof-create-btn" class="ml-auto px-4 py-1.5 bg-white text-black font-bold rounded-lg hover:bg-gray-200">作成</button>
                        </div>
                    </div>
                </details>
            </div>
        `;
        document.body.appendChild(modal);

        const close = () => modal.remove();
        modal.querySelector('#sc-prof-close').onclick = close;
        modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

        let pendingPinProfile = null;
        let loadedProfiles = [];
        let selectedEditColor = '#0ea5e9';
        const grid = modal.querySelector('#sc-prof-grid');
        const pinBox = modal.querySelector('#sc-prof-pin-box');
        const pinInput = modal.querySelector('#sc-prof-pin-input');
        const pinErr = modal.querySelector('#sc-prof-pin-err');
        const editBox = modal.querySelector('#sc-prof-edit-box');

        modal.querySelector('#sc-prof-edit-cancel').onclick = () => editBox.classList.add('hidden');
        modal.querySelectorAll('[data-pick-color]').forEach(b => {
            b.onclick = () => {
                selectedEditColor = b.dataset.pickColor;
                modal.querySelectorAll('[data-pick-color]').forEach(x => x.style.borderColor = x === b ? '#fff' : 'transparent');
            };
        });

        function openEditPanel(prof) {
            pinBox.classList.add('hidden');
            editBox.classList.remove('hidden');
            modal.querySelector('#sc-prof-edit-id').value = prof.id;
            modal.querySelector('#sc-prof-edit-name').value = prof.name || '';
            modal.querySelector('#sc-prof-edit-rating').value = prof.is_kids ? 'G' : (prof.max_rating || 'all');
            modal.querySelector('#sc-prof-edit-kids').checked = Boolean(prof.is_kids);
            modal.querySelector('#sc-prof-edit-pin').value = '';
            modal.querySelector('#sc-prof-edit-clearpin').checked = false;
            selectedEditColor = prof.avatar_color || '#0ea5e9';
            modal.querySelectorAll('[data-pick-color]').forEach(x => {
                x.style.borderColor = x.dataset.pickColor === selectedEditColor ? '#fff' : 'transparent';
            });
        }

        modal.querySelector('#sc-prof-edit-save').onclick = async () => {
            const id = Number(modal.querySelector('#sc-prof-edit-id').value);
            const name = modal.querySelector('#sc-prof-edit-name').value.trim();
            const is_kids = modal.querySelector('#sc-prof-edit-kids').checked;
            const max_rating = is_kids ? 'G' : modal.querySelector('#sc-prof-edit-rating').value;
            const pin = modal.querySelector('#sc-prof-edit-pin').value.trim();
            const clear_pin = modal.querySelector('#sc-prof-edit-clearpin').checked;
            if (!name) return;
            const res = await fetch(`/video/api/profiles/${encodeURIComponent(id)}`, {
                method: 'PUT',
                headers,
                credentials: 'same-origin',
                body: JSON.stringify({ name, is_kids, max_rating, avatar_color: selectedEditColor, pin, clear_pin })
            });
            const data = await res.json();
            if (!res.ok) {
                if (window.uiToast) window.uiToast(data.error || '更新に失敗しました', 'error');
                return;
            }
            const cur = getActiveProfile();
            if (cur && Number(cur.id) === id && data.profile) {
                setActiveProfile(data.profile);
                applyActiveProfileBadgeToPage(data.profile);
            }
            editBox.classList.add('hidden');
            if (window.uiToast) window.uiToast('プロフィール設定を保存しました', 'success');
            loadProfiles();
        };

        async function doSwitch(profId, pin = '') {
            pinErr.classList.add('hidden');
            const res = await fetch('/video/api/profiles/switch', {
                method: 'POST',
                headers,
                credentials: 'same-origin',
                body: JSON.stringify({ profileId: profId, pin })
            });
            const data = await res.json();
            if (!res.ok) {
                if (data.requirePin) {
                    pinErr.textContent = data.error || 'PINが違います';
                    pinErr.classList.remove('hidden');
                    return;
                }
                if (window.uiToast) window.uiToast(data.error || '切替失敗', 'error');
                return;
            }
            setActiveProfile(data.profile);
            applyActiveProfileBadgeToPage(data.profile);
            close();
            if (window.uiToast) window.uiToast(`「${data.profile.name}」プロフィールに切り替えました`, 'success');
            if (typeof onSwitched === 'function') {
                onSwitched(data.profile);
            } else {
                window.location.reload();
            }
        }

        async function loadProfiles() {
            const res = await fetch('/video/api/profiles', { headers, credentials: 'same-origin' });
            if (!res.ok) {
                grid.innerHTML = '<div class="col-span-full text-center text-red-400 text-xs">プロフィール取得に失敗しました</div>';
                return;
            }
            const profiles = await res.json();
            loadedProfiles = profiles;
            const activeFromServer = profiles.find(p => p.is_active) || profiles[0];
            if (activeFromServer) {
                setActiveProfile({
                    id: activeFromServer.id,
                    name: activeFromServer.name,
                    avatar_color: activeFromServer.avatar_color,
                    is_kids: Boolean(activeFromServer.is_kids),
                    max_rating: activeFromServer.is_kids ? 'G' : (activeFromServer.max_rating || 'all'),
                    has_pin: Boolean(activeFromServer.has_pin)
                });
            }
            grid.innerHTML = profiles.map(p => {
                const isAct = Boolean(p.is_active);
                const initial = escapeHtml((p.name || 'P').slice(0, 1).toUpperCase());
                const color = /^#[0-9a-fA-F]{3,8}$/.test(p.avatar_color || '') ? p.avatar_color : '#0ea5e9';
                const ratingLabel = p.is_kids ? 'G (キッズ)' : (p.max_rating && p.max_rating !== 'all' ? p.max_rating + '以下' : '制限なし');
                return `
                    <div class="relative group bg-white/5 hover:bg-white/10 border ${isAct ? 'border-sky-400 ring-2 ring-sky-500/35 bg-sky-500/5' : 'border-white/10'} rounded-xl p-3 flex flex-col items-center gap-1.5 cursor-pointer transition-all" data-prof-id="${p.id}" data-has-pin="${p.has_pin ? '1' : '0'}" data-prof-name="${escapeHtml(p.name)}">
                        ${isAct ? '<span class="absolute top-1.5 left-1.5 text-[9px] font-bold px-1.5 py-0.5 rounded bg-sky-500 text-black">使用中</span>' : ''}
                        <div class="w-12 h-12 rounded-full flex items-center justify-center text-lg font-black text-white shadow-inner mt-1" style="background:${color}">${initial}</div>
                        <div class="text-xs font-bold text-white truncate max-w-full">${escapeHtml(p.name)}</div>
                        <div class="flex items-center flex-wrap justify-center gap-1 text-[10px]">
                            ${p.is_kids ? '<span class="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold">KIDS</span>' : ''}
                            ${p.has_pin ? '<span class="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300" title="PIN保護中"><i class="fas fa-lock"></i></span>' : ''}
                            <span class="text-gray-400">${escapeHtml(ratingLabel)}</span>
                        </div>
                        <div class="text-[10px] text-gray-500 font-mono">履歴 ${p.history_count || 0} · リスト ${p.watchlist_count || 0}</div>
                        <div class="absolute top-1.5 right-1.5 flex gap-1 opacity-85 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
                            <button type="button" data-edit-prof="${p.id}" class="w-6 h-6 rounded-full bg-black/70 hover:bg-sky-500 text-gray-300 hover:text-white text-[10px]" title="編集・PIN設定"><i class="fas fa-pen"></i></button>
                            ${profiles.length > 1 ? `<button type="button" data-del-prof="${p.id}" class="w-6 h-6 rounded-full bg-black/70 hover:bg-red-600 text-gray-300 hover:text-white text-[10px]" title="削除"><i class="fas fa-trash"></i></button>` : ''}
                        </div>
                    </div>
                `;
            }).join('');

            grid.querySelectorAll('[data-prof-id]').forEach(el => {
                el.addEventListener('click', (e) => {
                    if (e.target.closest('[data-del-prof]') || e.target.closest('[data-edit-prof]')) return;
                    const id = Number(el.dataset.profId);
                    const hasPin = el.dataset.hasPin === '1';
                    const targetObj = loadedProfiles.find(x => Number(x.id) === id);
                    if (targetObj && targetObj.is_active) { close(); return; }
                    if (hasPin) {
                        editBox.classList.add('hidden');
                        pendingPinProfile = id;
                        modal.querySelector('#sc-prof-pin-label').textContent = el.dataset.profName;
                        pinBox.classList.remove('hidden');
                        pinInput.value = '';
                        pinErr.classList.add('hidden');
                        pinInput.focus();
                    } else {
                        doSwitch(id, '');
                    }
                });
            });

            grid.querySelectorAll('[data-edit-prof]').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const p = loadedProfiles.find(x => Number(x.id) === Number(btn.dataset.editProf));
                    if (p) openEditPanel(p);
                });
            });

            grid.querySelectorAll('[data-del-prof]').forEach(btn => {
                btn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const id = btn.dataset.delProf;
                    const delRes = await fetch(`/video/api/profiles/${encodeURIComponent(id)}`, { method: 'DELETE', headers, credentials: 'same-origin' });
                    if (delRes.ok) {
                        if (window.uiToast) window.uiToast('プロフィールを削除しました');
                        loadProfiles();
                    }
                });
            });
        }

        modal.querySelector('#sc-prof-pin-submit').onclick = () => {
            if (pendingPinProfile) doSwitch(pendingPinProfile, pinInput.value.trim());
        };
        pinInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && pendingPinProfile) doSwitch(pendingPinProfile, pinInput.value.trim());
        });

        modal.querySelector('#sc-prof-create-btn').onclick = async () => {
            const name = modal.querySelector('#sc-prof-new-name').value.trim();
            const is_kids = modal.querySelector('#sc-prof-new-kids').checked;
            const max_rating = is_kids ? 'G' : modal.querySelector('#sc-prof-new-rating').value;
            const pin = modal.querySelector('#sc-prof-new-pin').value.trim();
            if (!name) return;
            const res = await fetch('/video/api/profiles', {
                method: 'POST',
                headers,
                credentials: 'same-origin',
                body: JSON.stringify({ name, is_kids, max_rating, pin })
            });
            const d = await res.json();
            if (!res.ok) {
                if (window.uiToast) window.uiToast(d.error || '作成失敗', 'error');
                return;
            }
            modal.querySelector('#sc-prof-new-name').value = '';
            modal.querySelector('#sc-prof-new-pin').value = '';
            if (window.uiToast) window.uiToast(`「${name}」プロフィールを作成しました`, 'success');
            loadProfiles();
        };

        loadProfiles();
    }

    // ヘッダーのアバター色・プロフィール名・キッズ固定表示をアクティブプロフィールと完全同期
    function applyActiveProfileBadgeToPage(prof) {
        const p = prof || getActiveProfile();
        const badgeName = document.getElementById('dropdown-active-profile-name');
        if (badgeName) badgeName.textContent = p && p.name ? p.name : '';

        const pill = document.getElementById('header-profile-pill');
        const pillText = document.getElementById('header-profile-pill-text');
        if (pill && pillText) {
            const maxR = getMaxRatingPref();
            if (p && p.is_kids) {
                pillText.textContent = `${p.name} (KIDS)`;
                pill.classList.remove('hidden');
                pill.classList.add('inline-flex');
            } else if (p && p.name && (p.max_rating && p.max_rating !== 'all')) {
                pillText.textContent = `${p.name} (${p.max_rating})`;
                pill.classList.remove('hidden');
                pill.classList.add('inline-flex');
            } else if (maxR && maxR !== 'all') {
                pillText.textContent = `制限: ${maxR}`;
                pill.classList.remove('hidden');
                pill.classList.add('inline-flex');
            } else {
                pill.classList.add('hidden');
                pill.classList.remove('inline-flex');
            }
        }

        // キッズプロフィール中は手動で年齢制限を緩められないようロック表示
        const ratingSel = document.getElementById('rating-filter-select');
        if (ratingSel) {
            if (p && p.is_kids) {
                ratingSel.value = 'G';
                ratingSel.disabled = true;
                ratingSel.title = 'キッズプロフィール中は G に固定されます（解除にはプロフィール切替が必要）';
            } else {
                ratingSel.disabled = false;
                ratingSel.title = '';
                if (p && p.max_rating) ratingSel.value = p.max_rating;
            }
        }

        // アバター背景色とイニシャルをプロフィールカラーへ反映 (画像未設定時またはキッズプロフィール時)
        const avatarBtn = document.getElementById('user-avatar-btn');
        const initialEl = document.getElementById('user-initial');
        if (avatarBtn && p && p.name) {
            const color = /^#[0-9a-fA-F]{3,8}$/.test(p.avatar_color || '') ? p.avatar_color : '#0ea5e9';
            if (p.is_kids) {
                avatarBtn.style.backgroundImage = 'none';
                avatarBtn.style.backgroundColor = color;
                if (initialEl) {
                    initialEl.style.display = 'inline';
                    initialEl.textContent = p.name.slice(0, 1).toUpperCase();
                }
            }
        }
    }

    // YouTube / TVer 風 初回起動画面スプラッシュ (ホーム初回またはTVモード起動時のみ)
    function initWebLaunchSplash() {
        if (window.self !== window.top) return; // ミニプレイヤーシェル内iframeではスプラッシュを出さない
        const p = window.location.pathname || '';
        const isHome = p === '/video/' || p === '/video' || /\/index\.html(?:$|\?)/.test(p);
        const isTv = new URLSearchParams(window.location.search).get('tv') === '1';
        if (!isHome && !isTv) return;
        try {
            if (!isTv && sessionStorage.getItem('sc_splash_done') === '1') return;
            sessionStorage.setItem('sc_splash_done', '1');
        } catch (e) {}
        if (document.getElementById('sc-web-splash')) return;

        const st = document.createElement('style');
        st.textContent = `
            #sc-web-splash { position:fixed; inset:0; z-index:99999; background:radial-gradient(circle at 50% 45%,#0c182c 0%,#05080f 65%); display:flex; flex-direction:column; align-items:center; justify-content:center; gap:14px; transition:opacity .32s ease, transform .32s ease; }
            #sc-web-splash.hide { opacity:0; transform:scale(1.03); pointer-events:none; }
            #sc-web-splash .emblem { filter:drop-shadow(0 0 24px rgba(0,168,225,.45)); animation:scSpPop .38s cubic-bezier(.22,1,.36,1) both; }
            #sc-web-splash .word { font-size:30px; font-weight:800; color:#fff; letter-spacing:.02em; animation:scSpUp .42s cubic-bezier(.22,1,.36,1) .1s both; }
            #sc-web-splash .word span { color:#00a8e1; }
            #sc-web-splash .bar { width:168px; height:3px; border-radius:999px; background:rgba(255,255,255,.12); overflow:hidden; margin-top:4px; }
            #sc-web-splash .bar i { display:block; width:45%; height:100%; background:#00a8e1; border-radius:999px; animation:scSpSw 1s ease-in-out infinite; }
            @keyframes scSpPop { from{opacity:0;transform:scale(.76)} to{opacity:1;transform:scale(1)} }
            @keyframes scSpUp { from{opacity:0;transform:translateY(10px)} to{opacity:1;transform:translateY(0)} }
            @keyframes scSpSw { 0%{transform:translateX(-110%)} 100%{transform:translateX(260%)} }
        `;
        document.head.appendChild(st);
        const div = document.createElement('div');
        div.id = 'sc-web-splash';
        div.innerHTML = `<div class="emblem"><svg viewBox="0 0 64 64" width="70" height="70"><circle cx="32" cy="32" r="30" fill="#00a8e1"/><polygon points="25,19 48,32 25,45" fill="#05080f"/></svg></div><div class="word">Stream<span>${isTv ? 'TV' : 'Cast'}</span></div><div class="bar"><i></i></div>`;
        document.body.appendChild(div);
        setTimeout(() => {
            div.classList.add('hide');
            setTimeout(() => div.remove(), 360);
        }, 780);
    }

    // TV / 10-foot リモコン・十字キー 行認識型フォーカスナビゲーション (全Webページ対応)
    function initTvDpadNavigation() {
        if (window.__scTvDpadBound) return;
        window.__scTvDpadBound = true;

        const style = document.createElement('style');
        style.textContent = `
            body.sc-tv-mode .scroll-smooth,
            body.sc-tv-mode [id^="track-"],
            body.sc-tv-mode .overflow-x-auto {
                scroll-behavior: auto !important;
            }
            body.sc-tv-mode .sc-tv-focused {
                outline: 3.5px solid #00a8e1 !important;
                outline-offset: 2px !important;
                box-shadow: 0 0 0 6px rgba(0, 168, 225, 0.36), 0 10px 26px rgba(0, 0, 0, 0.65) !important;
                border-radius: 10px !important;
                position: relative !important;
                z-index: 30 !important;
                transform: scale(1.025);
                transition: transform 0.1s ease, box-shadow 0.1s ease;
            }
            body.sc-tv-mode header .sc-tv-focused,
            body.sc-tv-mode #home-quick-pills .sc-tv-focused {
                transform: scale(1.04);
            }
        `;
        document.head.appendChild(style);

        const CARD_SELECTOR = [
            '.sc-cinema-card',
            '.pv-card',
            '.video-card',
            '.poster-card',
            '.series-card',
            '[data-tv-focusable]',
            'div[onclick*="watch.html"]',
            'div[onclick*="playlist.html"]',
            'div[onclick*="channel.html"]',
            'div[onclick*="switchToVideo"]',
            'article[onclick]'
        ].join(', ');

        const BASE_SELECTOR = [
            CARD_SELECTOR,
            'a[href]',
            'button:not([disabled])',
            'input:not([type="hidden"]):not([disabled])',
            'select:not([disabled])'
        ].join(', ');

        let lastTvFocused = null;
        let preferredCol = 0;
        let lastDpadTs = 0;
        let lastDpadAction = '';
        const rowLastCol = new WeakMap();

        function isElementTrulyVisible(el) {
            if (!el || !el.isConnected) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 14 || r.height < 14) return false;
            let cur = el;
            while (cur && cur !== document.documentElement) {
                if (cur.nodeType !== 1) break;
                if (cur.classList && cur.classList.contains('hidden')) return false;
                if (cur.getAttribute && cur.getAttribute('aria-hidden') === 'true') return false;
                const st = getComputedStyle(cur);
                if (st.display === 'none' || st.visibility === 'hidden') return false;
                const op = parseFloat(st.opacity || '1');
                if (!Number.isNaN(op) && op <= 0.05) return false;
                cur = cur.parentElement;
            }
            return true;
        }

        function isIgnoredControl(el) {
            if (el.closest('#tv-rx-badge, #sc-global-tv-rx-badge, #hero-dots, .pv-card-hover-info, .vjs-control-bar, .vjs-text-track-display, .vjs-loading-spinner, .vjs-modal-dialog, #sc-toast-container, footer, #mobile-bottom-nav')) {
                return true;
            }
            if (el.classList.contains('scroll-arrow') || el.classList.contains('h-dot')) return true;
            const oc = el.getAttribute('onclick') || '';
            if (/prevHero|nextHero|scrollRow|goHero/.test(oc)) return true;
            // カルーセル見出し横の「すべて見る ›」小リンクは行間移動を邪魔するため除外
            const rowHdr = el.closest('.carousel-row > div:first-child');
            if (rowHdr && el.tagName === 'A') return true;
            // ヘッダーのドロップダウン閉鎖時は除外
            const dd = el.closest('#user-dropdown, #notif-dropdown, #settings-menu, #more-actions-menu');
            if (dd && dd.classList.contains('hidden')) return true;
            return false;
        }

        function getFocusables() {
            const raw = Array.from(document.querySelectorAll(BASE_SELECTOR));
            const seen = new Set();
            const cards = new Set();
            const candidates = [];

            // 先にカード要素を確定（カード内部の小ボタン・子リンクを重複登録しないため）
            for (const el of raw) {
                if (seen.has(el)) continue;
                if (isIgnoredControl(el)) continue;
                if (!isElementTrulyVisible(el)) continue;
                if (el.matches(CARD_SELECTOR)) {
                    cards.add(el);
                }
                seen.add(el);
                candidates.push(el);
            }

            return candidates.filter(el => {
                // カードの子孫要素（カード内のホバー再生ボタンや小アイコンリンク等）は除外し、カード1枚を1ユニットとする
                let p = el.parentElement;
                while (p && p !== document.body) {
                    if (cards.has(p)) return false;
                    p = p.parentElement;
                }
                // アクティブでないヒーローアイテム内は除外
                const heroItem = el.closest('.hero-item');
                if (heroItem && !isElementTrulyVisible(heroItem)) return false;
                return true;
            });
        }

        function findRowContainer(el) {
            // 横スクロールカルーセル / ピルバー / ヘッダー / ヒーロー / 関連動画カラムを明確な行コンテナとして識別
            const track = el.closest('[id^="track-"], #home-quick-pills, #hero-slider-track, header, #mobile-bottom-nav, nav, #related-videos-container, #playlist-episodes-list, #playlist-items-container');
            if (track) return track;
            // 横スクロールする親コンテナ
            let p = el.parentElement;
            for (let depth = 0; depth < 3 && p && p !== document.body; depth++, p = p.parentElement) {
                const st = getComputedStyle(p);
                if ((st.overflowX === 'auto' || st.overflowX === 'scroll') && p.scrollWidth > p.clientWidth + 20) {
                    return p;
                }
            }
            return null;
        }

        function buildNavRows() {
            const list = getFocusables();
            const containerMap = new Map();
            const loose = [];

            for (const el of list) {
                const r = el.getBoundingClientRect();
                const absTop = r.top + window.scrollY;
                const absLeft = r.left + window.scrollX;
                const entry = { el, rect: r, absTop, absLeft, cx: r.left + r.width / 2, cy: absTop + r.height / 2 };
                const cont = findRowContainer(el);
                if (cont) {
                    if (!containerMap.has(cont)) containerMap.set(cont, []);
                    containerMap.get(cont).push(entry);
                } else {
                    loose.push(entry);
                }
            }

            const rows = [];

            // 1. 明確な行コンテナ（カルーセル行・ヘッダー・ヒーロー・ジャンルバー・縦関連リスト）
            for (const [cont, entries] of containerMap.entries()) {
                const cst = getComputedStyle(cont);
                // 関連動画リストなど縦積みのコンテナは1アイテム=1行にして2カラム混在を完全防止
                const isVerticalList = cont.id === 'related-videos-container' || cont.id === 'playlist-episodes-list' || cont.id === 'playlist-items-container';
                if (isVerticalList) {
                    entries.sort((a, b) => a.absTop - b.absTop);
                    for (const e of entries) {
                        rows.push({ container: cont, items: [e], avgY: e.cy, isCardRow: true });
                    }
                    continue;
                }
                if (cst.display === 'grid') {
                    // グリッドはY座標ごとに行分割（他カラムと混ざらないよう親単位で分割）
                    const gRows = [];
                    entries.sort((a, b) => (a.absTop - b.absTop) || (a.absLeft - b.absLeft));
                    for (const e of entries) {
                        const hit = gRows.find(gr => Math.abs(gr.avgY - e.cy) < 42);
                        if (hit) { hit.items.push(e); hit.avgY = hit.items.reduce((s, x) => s + x.cy, 0) / hit.items.length; }
                        else gRows.push({ container: cont, items: [e], avgY: e.cy, isCardRow: e.el.matches(CARD_SELECTOR) });
                    }
                    rows.push(...gRows);
                    continue;
                }
                // 横スクロール内はDOM順（左→右）をそのまま維持（rect.leftの丸め誤差で順序逆転しない）
                const isFixedTopHeader = cont.tagName === 'HEADER' || (cst.position === 'fixed' && entries[0].rect.top < 120);
                const avgY = isFixedTopHeader ? -100000 : (entries.reduce((s, e) => s + e.cy, 0) / entries.length);
                const isCardRow = entries.some(e => e.el.matches(CARD_SELECTOR));
                rows.push({ container: cont, items: entries, avgY, isCardRow });
            }

            // 2. その他の要素は「同じ親セクション・同じ横ゾーン」かつ絶対Y座標が近いもの同士で1行にまとめる
            loose.sort((a, b) => (a.absTop - b.absTop) || (a.absLeft - b.absLeft));
            for (const entry of loose) {
                const sec = entry.el.closest('section, aside, main') || document.body;
                const lastRow = rows.find(row => !row.container && row._sec === sec && Math.abs(row.avgY - entry.cy) < 36);
                if (lastRow) {
                    lastRow.items.push(entry);
                    lastRow.avgY = lastRow.items.reduce((s, e) => s + e.cy, 0) / lastRow.items.length;
                    if (entry.el.matches(CARD_SELECTOR)) lastRow.isCardRow = true;
                } else {
                    rows.push({ container: null, _sec: sec, items: [entry], avgY: entry.cy, isCardRow: entry.el.matches(CARD_SELECTOR) });
                }
            }

            for (const row of rows) {
                if (!row.container || row.container.tagName === 'HEADER') {
                    row.items.sort((a, b) => a.rect.left - b.rect.left);
                }
            }
            rows.sort((a, b) => a.avgY - b.avgY);
            return rows;
        }

        function setTvFocus(el) {
            if (!el) return;
            document.body.classList.add('sc-tv-mode');
            document.querySelectorAll('.sc-tv-focused').forEach(n => n.classList.remove('sc-tv-focused'));
            if (!el.hasAttribute('tabindex') && !['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) {
                el.setAttribute('tabindex', '0');
            }
            el.classList.add('sc-tv-focused');
            lastTvFocused = el;
            // ブラウザの勝手な自動スクロールで座標が壊れないよう preventScroll: true
            try { el.focus({ preventScroll: true }); } catch (e) {}

            // 横スクロールコンテナを即座に中央付近へ合わせる（scroll-behavior: auto 強制済み）
            const hScroll = el.closest('[id^="track-"], #home-quick-pills, .overflow-x-auto');
            if (hScroll && hScroll.scrollWidth > hScroll.clientWidth + 10) {
                const hr = hScroll.getBoundingClientRect();
                const er = el.getBoundingClientRect();
                const targetLeft = hScroll.scrollLeft + (er.left - hr.left) - (hr.width - er.width) / 2;
                hScroll.scrollLeft = Math.max(0, targetLeft);
            }

            // 縦位置も固定ヘッダーと被らない位置へ即座にスクロール
            const er2 = el.getBoundingClientRect();
            const isFixedTop = Boolean(el.closest('header'));
            const isFixedBottom = Boolean(el.closest('#mobile-bottom-nav'));
            if (!isFixedTop && !isFixedBottom) {
                const headerH = (document.querySelector('header')?.getBoundingClientRect().height || 64) + 28;
                const bottomPad = 96;
                if (er2.top < headerH || er2.bottom > window.innerHeight - bottomPad) {
                    const targetTop = window.scrollY + er2.top - Math.max(headerH + 16, (window.innerHeight - er2.height) * 0.42);
                    window.scrollTo(0, Math.max(0, targetTop));
                }
            }
        }

        function pickInitialTarget(rows) {
            if (!rows.length) return null;
            const firstCardRow = rows.find(row => row.isCardRow && row.items.length > 0);
            if (firstCardRow) {
                preferredCol = 0;
                return firstCardRow.items[0].el;
            }
            for (const row of rows) {
                if (row.container && row.container.tagName === 'HEADER') continue;
                if (row.items.length > 0) {
                    preferredCol = 0;
                    return row.items[0].el;
                }
            }
            preferredCol = 0;
            return rows[0].items[0]?.el || null;
        }

        function moveDpad(dir) {
            const rows = buildNavRows();
            if (!rows.length) return null;

            const cur = (lastTvFocused && document.contains(lastTvFocused)) ? lastTvFocused : null;
            let curRowIdx = -1;
            let curColIdx = -1;

            if (cur) {
                for (let r = 0; r < rows.length; r++) {
                    const c = rows[r].items.findIndex(it => it.el === cur);
                    if (c !== -1) {
                        curRowIdx = r;
                        curColIdx = c;
                        break;
                    }
                }
            }

            if (curRowIdx === -1) {
                const initEl = pickInitialTarget(rows);
                if (initEl) setTvFocus(initEl);
                return initEl;
            }

            const curRow = rows[curRowIdx];
            if (dir === 'ArrowLeft') {
                const nextCol = Math.max(0, curColIdx - 1);
                preferredCol = nextCol;
                if (curRow.container) rowLastCol.set(curRow.container, nextCol);
                const target = curRow.items[nextCol].el;
                setTvFocus(target);
                return target;
            }
            if (dir === 'ArrowRight') {
                const nextCol = Math.min(curRow.items.length - 1, curColIdx + 1);
                preferredCol = nextCol;
                if (curRow.container) rowLastCol.set(curRow.container, nextCol);
                const target = curRow.items[nextCol].el;
                setTvFocus(target);
                return target;
            }

            // 上下移動: 1つ上または1つ下の行へ厳密に移動（各行の列インデックスを厳密に保持し、絶対に左右へ飛ばない）
            const targetRowIdx = dir === 'ArrowUp' ? curRowIdx - 1 : curRowIdx + 1;
            if (targetRowIdx < 0 || targetRowIdx >= rows.length) {
                return cur;
            }

            const targetRow = rows[targetRowIdx];
            const remembered = targetRow.container ? rowLastCol.get(targetRow.container) : undefined;
            const desiredCol = typeof remembered === 'number' ? remembered : preferredCol;
            const targetCol = Math.max(0, Math.min(targetRow.items.length - 1, desiredCol));
            const target = targetRow.items[targetCol].el;
            if (targetRow.container) rowLastCol.set(targetRow.container, targetCol);
            setTvFocus(target);
            return target;
        }

        function activateElement(target) {
            if (!target || target === document.body) return false;
            if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
                target.focus();
                return true;
            }
            if (target.tagName === 'A' && target.href) {
                target.click();
                return true;
            }
            // div カードの onclick="window.location.href=..." や switchToVideo(...) を確実に発火
            target.click();
            return true;
        }

        function handleDpadAction(action) {
            // リモコンの誤二重発火 (65ms以内の同一アクション) を防止
            const now = Date.now();
            if (action === lastDpadAction && (now - lastDpadTs) < 65) return true;
            lastDpadAction = action;
            lastDpadTs = now;

            const dirMap = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
            if (action === 'home') {
                window.location.href = '/video/';
                return true;
            }
            if (action === 'back') {
                const openSheet = document.querySelector('#shorts-comments-backdrop:not(.hidden), #cast-tv-modal:not(.hidden), #detail-modal:not(.hidden), #sc-cmd-palette');
                if (openSheet) {
                    openSheet.click();
                    return true;
                }
                window.history.back();
                return true;
            }

            // ショート画面の専用操作 (上下で次の動画、左右でシーク、決定で再生/一時停止)
            if (window.location.pathname.includes('shorts.html')) {
                const feed = document.getElementById('shorts-feed');
                const activeVid = document.querySelector('#shorts-fs-video-slot video') ||
                    (typeof activeSlideIdx === 'number' && activeSlideIdx >= 0
                        ? document.querySelector(`.short-slide[data-idx="${activeSlideIdx}"] video`)
                        : document.querySelector('#shorts-feed video'));
                if (action === 'up' && feed) {
                    feed.scrollBy({ top: -feed.clientHeight, behavior: 'smooth' });
                    return true;
                }
                if (action === 'down' && feed) {
                    feed.scrollBy({ top: feed.clientHeight, behavior: 'smooth' });
                    return true;
                }
                if (action === 'left' && activeVid) {
                    activeVid.currentTime = Math.max(0, (activeVid.currentTime || 0) - 5);
                    return true;
                }
                if (action === 'right' && activeVid) {
                    activeVid.currentTime = Math.min(activeVid.duration || 99999, (activeVid.currentTime || 0) + 5);
                    return true;
                }
                if (action === 'select' && activeVid) {
                    if (activeVid.paused) activeVid.play().catch(() => {});
                    else activeVid.pause();
                    return true;
                }
            }

            if (dirMap[action]) {
                moveDpad(dirMap[action]);
                return true;
            }

            if (action === 'select') {
                const target = (lastTvFocused && document.contains(lastTvFocused))
                    ? lastTvFocused
                    : document.querySelector('.sc-tv-focused');
                if (target && target !== document.body) {
                    return activateElement(target);
                }
                // まだ何も選択されていない状態で決定を押したら、最初の動画カードにフォーカスを当てる
                const rows = buildNavRows();
                const initEl = pickInitialTarget(rows);
                if (initEl) setTvFocus(initEl);
                return true;
            }
            return false;
        }

        window.scTvDpadMove = handleDpadAction;

        document.addEventListener('keydown', (e) => {
            const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
            if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
            // 動画プレイヤー再生中の watch.html では左右/上下キーはプレイヤーシーク・音量に譲る
            if (window.location.pathname.includes('watch.html') && document.querySelector('.video-js') && !e.shiftKey) return;

            if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
                e.preventDefault();
                moveDpad(e.key);
            } else if (e.key === 'Enter' && document.body.classList.contains('sc-tv-mode')) {
                const active = (lastTvFocused && document.contains(lastTvFocused)) ? lastTvFocused : document.querySelector('.sc-tv-focused');
                if (active && active !== document.body) {
                    e.preventDefault();
                    activateElement(active);
                }
            }
        });

        document.addEventListener('pointerdown', () => {
            if (document.body.classList.contains('sc-tv-mode')) {
                document.body.classList.remove('sc-tv-mode');
                document.querySelectorAll('.sc-tv-focused').forEach(n => n.classList.remove('sc-tv-focused'));
                lastTvFocused = null;
                preferredCol = 0;
            }
        }, { passive: true });
    }

    // 全ページ共通 Web TV レシーバー (watch.html 以外でもTV待機接続・十字キー・キャスト受信を維持)
    function initGlobalWebTvReceiver() {
        if (window.__scGlobalTvRxBound) return;
        const p = window.location.pathname || '';
        if (/\/(?:watch|remote|login|register|tv-activate|manage|tasks|upload)\.html(?:$|\?)/.test(p)) return;
        const params = new URLSearchParams(window.location.search);
        if (params.get('tv') === '1') {
            try { localStorage.setItem('sc_web_tv_rx', '1'); } catch (e) {}
        }
        if (localStorage.getItem('sc_web_tv_rx') !== '1') return;
        const token = localStorage.getItem('token');
        if (!token) return;
        window.__scGlobalTvRxBound = true;

        function getDevId() {
            let id = localStorage.getItem('sc_web_tv_device_id');
            if (!id) {
                id = 'webtv_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
                try { localStorage.setItem('sc_web_tv_device_id', id); } catch (e) {}
            }
            return id;
        }
        function getDevName() {
            const ua = navigator.userAgent || '';
            if (/Android TV|BRAVIA|AFT|GoogleTV|SMART-TV|SmartTV|Tizen|Web0S/i.test(ua)) return 'Web TV (Smart TV)';
            if (/iPad/i.test(ua)) return 'Web TV (iPad)';
            if (/iPhone/i.test(ua)) return 'Web TV (iPhone)';
            if (/Android/i.test(ua)) return 'Web TV (Android)';
            if (/Windows/i.test(ua)) return 'Web TV (Windows PC)';
            if (/Macintosh|Mac OS/i.test(ua)) return 'Web TV (Mac)';
            return 'Web TV (Browser)';
        }

        let badge = document.getElementById('sc-global-tv-rx-badge');
        if (!badge) {
            badge = document.createElement('div');
            badge.id = 'sc-global-tv-rx-badge';
            badge.className = 'fixed bottom-[74px] md:bottom-4 left-3 md:left-4 z-[80] bg-[#0d1424]/92 border border-[#00a8e1]/50 backdrop-blur-md rounded-full px-3 py-1.5 text-xs text-white shadow-2xl flex items-center gap-2 max-w-[calc(100vw-24px)]';
            badge.innerHTML = `
                <span id="sc-gtv-dot" class="w-2 h-2 rounded-full bg-amber-400 shrink-0"></span>
                <span id="sc-gtv-lbl" class="text-[11px] font-bold text-gray-200 shrink-0">TV接続中</span>
                <span class="text-white/30">/</span>
                <strong id="sc-gtv-pin" class="font-mono text-[#00a8e1] text-xs tracking-widest">------</strong>
                <button type="button" id="sc-gtv-close" class="text-gray-400 hover:text-white pl-1 shrink-0" title="TV待機を終了"><i class="fas fa-times"></i></button>
            `;
            document.body.appendChild(badge);
        }

        let ws = null;
        let active = true;
        let pingTimer = null;
        let reconnTimer = null;

        const closeBtn = document.getElementById('sc-gtv-close');
        if (closeBtn) {
            closeBtn.onclick = () => {
                active = false;
                try { localStorage.removeItem('sc_web_tv_rx'); } catch (e) {}
                clearInterval(pingTimer);
                clearTimeout(reconnTimer);
                if (ws && ws.readyState === WebSocket.OPEN) {
                    try { ws.send(JSON.stringify({ type: 'device_unregister', deviceId: getDevId(), token })); } catch (e) {}
                    try { ws.close(); } catch (e) {}
                }
                badge.remove();
            };
        }

        function setPill(connected, pin) {
            const dot = document.getElementById('sc-gtv-dot');
            const lbl = document.getElementById('sc-gtv-lbl');
            const pinEl = document.getElementById('sc-gtv-pin');
            if (dot) dot.className = connected ? 'w-2 h-2 rounded-full bg-emerald-400 shrink-0' : 'w-2 h-2 rounded-full bg-amber-400 shrink-0';
            if (lbl) lbl.textContent = connected ? 'TV待機中' : '再接続中';
            if (pin && pinEl) pinEl.textContent = pin;
        }

        function sendPageState() {
            if (!ws || ws.readyState !== WebSocket.OPEN) return;
            const screenName = p.includes('search') ? 'search' : (p.includes('shorts') ? 'shorts' : (p.includes('playlist') ? 'playlist' : 'home'));
            try {
                ws.send(JSON.stringify({
                    type: 'device_state',
                    deviceId: getDevId(),
                    token,
                    state: { videoId: '', title: document.title.replace(/\s*-\s*StreamCast.*$/, ''), playing: false, currentTime: 0, duration: 0, screen: screenName }
                }));
            } catch (e) {}
        }

        function connect() {
            if (!active) return;
            const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
            const sock = new WebSocket(`${proto}//${location.host}/video/ws`);
            ws = sock;
            sock.onopen = () => {
                if (!active || ws !== sock || sock.readyState !== WebSocket.OPEN) return;
                try {
                    sock.send(JSON.stringify({
                        type: 'device_register',
                        deviceId: getDevId(),
                        name: getDevName(),
                        deviceType: 'web_tv',
                        platform: 'web',
                        token
                    }));
                } catch (e) {}
            };
            sock.onmessage = (ev) => {
                try {
                    const m = JSON.parse(ev.data);
                    if (m.type === 'device_registered' && m.device) {
                        setPill(true, m.device.pairingPin || '------');
                        sendPageState();
                    } else if (m.type === 'device_pong') {
                        setPill(true, m.pairingPin || null);
                    } else if (m.type === 'tv_command') {
                        const a = m.action;
                        const val = m.value;
                        if (a === 'cast_play' && m.payload && m.payload.videoId) {
                            const pl = m.payload;
                            const qs = new URLSearchParams({ id: pl.videoId, autoplay: '1', tv: '1' });
                            if (pl.startSec > 0) qs.set('t', String(Math.floor(pl.startSec)));
                            if (pl.listId) qs.set('list', pl.listId);
                            window.location.href = `/video/watch.html?${qs.toString()}`;
                        } else if (a === 'dpad') {
                            if (typeof window.scTvDpadMove === 'function') window.scTvDpadMove(val);
                        } else if (a === 'text_input' && typeof val === 'string' && val.trim()) {
                            window.location.href = `/video/search.html?q=${encodeURIComponent(val.trim())}`;
                        } else if (a === 'toggle_play' || a === 'play' || a === 'pause') {
                            if (typeof window.scTvDpadMove === 'function') window.scTvDpadMove('select');
                        }
                    }
                } catch (e) {}
            };
            ws.onclose = () => {
                if (!active) return;
                setPill(false, null);
                clearTimeout(reconnTimer);
                reconnTimer = setTimeout(connect, 3500);
            };
        }

        connect();
        pingTimer = setInterval(() => {
            if (!active) return;
            if (!ws || ws.readyState === WebSocket.CLOSED) connect();
            else if (ws.readyState === WebSocket.OPEN) {
                try { ws.send(JSON.stringify({ type: 'device_ping', deviceId: getDevId(), token })); } catch (e) {}
            }
        }, 20000);
    }

    // 全ページ共通: モバイル下部ナビのユーザーアイコン表示 + 全ページヘッダーにアバターボタン＆メニュー表示
    function initGlobalUserAvatarUI() {
        if (window.__scGlobalAvatarBound) return;
        window.__scGlobalAvatarBound = true;

        const path = window.location.pathname || '';
        const isAuthPage = /\/(?:login|register|tv-activate)\.html(?:$|\?)/.test(path);
        const isHomePage = path === '/video/' || path === '/video' || /\/index\.html(?:$|\?)/.test(path);

        function applyAvatarToBottomNav(user) {
            const link = document.getElementById('mobile-bottom-user-link');
            if (!link) return;
            if (user && user.id) {
                link.href = `/video/channel.html?id=${encodeURIComponent(user.id)}`;
            }
            const iconEl = link.querySelector('i.fa-user-circle, .sc-bottom-user-avatar');
            if (!iconEl) return;
            if (!user || !user.id) return;

            const wrap = document.createElement('span');
            wrap.className = 'sc-bottom-user-avatar rounded-full overflow-hidden border border-white/30 bg-[#00a8e1] text-black font-black text-[10px] flex items-center justify-center shrink-0';
            wrap.style.cssText = 'width:20px;height:20px;min-width:20px;min-height:20px;border-radius:9999px;display:inline-flex;align-items:center;justify-content:center;overflow:hidden;';
            if (user.icon) {
                const img = document.createElement('img');
                img.src = `/video/uploads/users/${encodeURIComponent(user.icon)}`;
                img.alt = '';
                img.className = 'w-full h-full object-cover';
                img.onerror = () => {
                    wrap.textContent = (user.display_name || user.username || '?').charAt(0).toUpperCase();
                };
                wrap.appendChild(img);
            } else {
                wrap.textContent = (user.display_name || user.username || '?').charAt(0).toUpperCase();
            }
            iconEl.replaceWith(wrap);
        }

        function renderHeaderAvatarButton(user) {
            if (isAuthPage || isHomePage) return;
            const header = document.querySelector('header');
            if (!header) return;

            let btn = document.getElementById('sc-global-avatar-btn') || document.getElementById('user-avatar-btn');
            if (!btn) {
                // 既存の旧ユーザー領域があれば重複を避けるため隠す
                const oldArea = header.querySelector('#user-area');
                if (oldArea) { oldArea.classList.add('hidden'); oldArea.style.display = 'none'; }

                btn = document.createElement('button');
                btn.id = 'sc-global-avatar-btn';
                btn.type = 'button';
                btn.title = 'アカウントメニュー';
                btn.className = 'rounded-full bg-[#00a8e1] text-black font-black text-xs shadow-md overflow-hidden border border-white/25 shrink-0 pointer-events-auto cursor-pointer';
                btn.style.cssText = 'width:30px;height:30px;min-width:30px;min-height:30px;border-radius:9999px;display:inline-flex;align-items:center;justify-content:center;background-size:cover;background-position:center;flex-shrink:0;';

                // ヘッダー右側のアクションコンテナを探して末尾に追加
                const innerFlex = header.querySelector(':scope > div.flex.items-center.justify-between') || header;
                const directDivs = Array.from(innerFlex.children).filter(el => el.tagName === 'DIV');
                const rightBox = (directDivs.length >= 2 && getComputedStyle(directDivs[directDivs.length - 1]).display !== 'none')
                    ? directDivs[directDivs.length - 1]
                    : innerFlex;
                rightBox.appendChild(btn);
            }

            // ボタン中身をユーザーアイコン/イニシャルに同期
            if (user && user.icon) {
                btn.style.backgroundImage = `url('/video/uploads/users/${encodeURIComponent(user.icon)}')`;
                btn.textContent = '';
            } else if (user && (user.display_name || user.username)) {
                btn.style.backgroundImage = '';
                btn.textContent = (user.display_name || user.username).charAt(0).toUpperCase();
            } else {
                btn.style.backgroundImage = '';
                btn.textContent = '?';
            }

            // 共通ドロップダウン構築
            let dd = document.getElementById('sc-global-user-dropdown');
            if (!dd) {
                dd = document.createElement('div');
                dd.id = 'sc-global-user-dropdown';
                dd.className = 'hidden fixed right-3 top-14 w-56 max-w-[calc(100vw-24px)] bg-[#161f30]/98 border border-white/15 rounded-2xl shadow-2xl p-2.5 z-[95] text-xs space-y-1 backdrop-blur-xl text-white';
                document.body.appendChild(dd);

                document.addEventListener('click', (e) => {
                    if (!dd.classList.contains('hidden') && !dd.contains(e.target) && e.target !== btn && !btn.contains(e.target)) {
                        dd.classList.add('hidden');
                    }
                });
            }

            const isStaff = Boolean(user && (user.role === 'admin' || user.role === 'uploader'));
            const dispName = user ? (user.display_name || user.username || 'ユーザー') : 'ゲスト';
            dd.innerHTML = `
                <div class="px-2.5 py-2 border-b border-white/10">
                    <p class="text-gray-400 text-[10px]">${user ? 'サインイン中' : '未ログイン'}</p>
                    <p class="font-bold text-white text-sm truncate">${scEscapeHtml(dispName)}</p>
                </div>
                ${isStaff ? `<a href="/video/manage.html" class="flex items-center gap-2.5 px-2.5 py-2 text-gray-200 hover:bg-white/10 rounded-lg transition-colors"><i class="fas fa-cog text-[#00a8e1] w-4 text-center"></i> StreamCast Studio</a>` : ''}
                ${user && user.id ? `<a href="/video/channel.html?id=${encodeURIComponent(user.id)}" class="flex items-center gap-2.5 px-2.5 py-2 text-gray-200 hover:bg-white/10 rounded-lg transition-colors"><i class="fas fa-user-circle text-[#00a8e1] w-4 text-center"></i> チャンネルを見る</a>` : ''}
                <a href="/video/playlist.html" class="flex items-center gap-2.5 px-2.5 py-2 text-gray-200 hover:bg-white/10 rounded-lg transition-colors"><i class="fas fa-list text-[#00a8e1] w-4 text-center"></i> プレイリスト</a>
                <a href="/video/shorts.html" class="flex items-center gap-2.5 px-2.5 py-2 text-gray-200 hover:bg-white/10 rounded-lg transition-colors"><i class="fas fa-bolt text-[#00a8e1] w-4 text-center"></i> ショート</a>
                <a href="/video/history.html" class="flex items-center gap-2.5 px-2.5 py-2 text-gray-200 hover:bg-white/10 rounded-lg transition-colors"><i class="fas fa-history text-[#00a8e1] w-4 text-center"></i> 視聴履歴</a>
                <a href="/video/remote.html" class="flex items-center gap-2.5 px-2.5 py-2 text-gray-200 hover:bg-white/10 rounded-lg transition-colors"><i class="fas fa-tv text-[#00a8e1] w-4 text-center"></i> TVリモコン</a>
                ${isStaff ? `<a href="/video/upload.html" class="flex items-center gap-2.5 px-2.5 py-2 text-gray-200 hover:bg-white/10 rounded-lg transition-colors"><i class="fas fa-upload text-[#00a8e1] w-4 text-center"></i> 動画をアップロード</a>` : ''}
                <div class="pt-1.5 border-t border-white/10">
                    ${user
                        ? `<button type="button" id="sc-gdd-logout" class="w-full text-left px-2.5 py-2 text-red-400 hover:bg-white/10 rounded-lg font-bold transition-colors">サインアウト</button>`
                        : `<a href="/video/login.html?redirect=${encodeURIComponent(window.location.pathname + window.location.search)}" class="block px-2.5 py-2 text-[#00a8e1] hover:bg-white/10 rounded-lg font-bold transition-colors">ログイン</a>`
                    }
                </div>
            `;

            const logoutBtn = document.getElementById('sc-gdd-logout');
            if (logoutBtn) {
                logoutBtn.onclick = async () => {
                    try { await fetch('/video/api/logout', { method: 'POST', credentials: 'same-origin' }); } catch (e) {}
                    try { localStorage.removeItem('token'); localStorage.removeItem('user'); } catch (e) {}
                    window.location.href = '/video/login.html';
                };
            }

            btn.onclick = (e) => {
                e.stopPropagation();
                dd.classList.toggle('hidden');
            };
        }

        // 1. キャッシュ済みユーザー情報で即描画
        let cachedUser = null;
        try {
            const raw = localStorage.getItem('user');
            if (raw) cachedUser = JSON.parse(raw);
        } catch (e) {}
        applyAvatarToBottomNav(cachedUser);
        renderHeaderAvatarButton(cachedUser);

        // 2. Cookie / トークン双方で最新プロフィールを同期 (Cookieのみログイン時でも自動復元)
        const token = localStorage.getItem('token');
        const meHeaders = (token && token !== 'cookie-session') ? { 'Authorization': `Bearer ${token}` } : {};
        fetch('/video/api/users/me', {
            headers: meHeaders,
            credentials: 'same-origin'
        }).then(r => {
            if (r.status === 401) {
                try { localStorage.removeItem('token'); localStorage.removeItem('user'); } catch (e) {}
                applyAvatarToBottomNav(null);
                renderHeaderAvatarButton(null);
                return null;
            }
            return r.ok ? r.json() : null;
        }).then(u => {
            if (!u || !u.id) return;
            try {
                if (!localStorage.getItem('token')) localStorage.setItem('token', 'cookie-session');
                localStorage.setItem('user', JSON.stringify(u));
            } catch (e) {}
            applyAvatarToBottomNav(u);
            renderHeaderAvatarButton(u);
        }).catch(() => {});
    }

    // グローバル クイック検索 & コマンドパレット (Ctrl+K / ⌘K)
    function openQuickCommandPalette() {
        const existing = document.getElementById('sc-cmd-palette');
        if (existing) { existing.remove(); return; }

        const token = localStorage.getItem('token');
        const shortcuts = [
            { label: 'ホーム', sub: 'トップページ', icon: 'fa-home', href: '/video/' },
            { label: '検索・セリフ検索', sub: 'タイトル・タグ・字幕から探す', icon: 'fa-search', href: '/video/search.html' },
            { label: 'プレイリスト', sub: 'シリーズ・マイリスト', icon: 'fa-list', href: '/video/playlist.html' },
            { label: 'ライブ配信', sub: '配信中・予定一覧', icon: 'fa-broadcast-tower', href: '/video/live.html' },
        ];
        if (token) {
            shortcuts.push(
                { label: '投稿・URLダウンロード', sub: 'ファイル投稿 / URL取得', icon: 'fa-cloud-upload-alt', href: '/video/upload.html' },
                { label: '管理画面 (Studio)', sub: '動画・シリーズ管理', icon: 'fa-sliders-h', href: '/video/manage.html' },
                { label: 'サーバー処理モニター', sub: 'DL・変換・文字起こしの優先順位・一時停止', icon: 'fa-layer-group', href: '/video/tasks.html' },
                { label: 'プロフィール切替', sub: 'キッズモード / PIN設定', icon: 'fa-users', action: () => openProfileSwitcherModal() }
            );
        } else {
            shortcuts.push({ label: 'ログイン / 新規登録', sub: '履歴・設定を同期', icon: 'fa-sign-in-alt', href: '/video/login.html' });
        }

        const wrap = document.createElement('div');
        wrap.id = 'sc-cmd-palette';
        wrap.className = 'fixed inset-0 z-[10055] bg-black/75 backdrop-blur-sm flex items-start justify-center pt-[10vh] px-4';
        wrap.innerHTML = `
            <div class="w-full max-w-xl bg-[#151820] border border-white/15 rounded-2xl shadow-2xl overflow-hidden text-white">
                <div class="flex items-center gap-3 px-4 py-3 border-b border-white/10">
                    <i class="fas fa-search text-sky-400 text-sm"></i>
                    <input id="sc-cmd-input" type="text" placeholder="動画タイトル、セリフ、移動先ページを検索..." class="flex-1 bg-transparent text-sm text-white placeholder-gray-400 focus:outline-none">
                    <kbd class="hidden sm:inline-block text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/10 text-gray-400">ESC</kbd>
                </div>
                <div id="sc-cmd-results" class="max-h-[58vh] overflow-y-auto divide-y divide-white/5 p-2 space-y-1"></div>
                <div class="px-4 py-2 bg-black/30 border-t border-white/10 flex items-center justify-between text-[10px] text-gray-400">
                    <span><kbd class="px-1 py-0.5 rounded bg-white/10 font-mono">↑↓</kbd> 選択 · <kbd class="px-1 py-0.5 rounded bg-white/10 font-mono">Enter</kbd> 開く</span>
                    <span>どこでも <kbd class="px-1 py-0.5 rounded bg-white/10 font-mono">Ctrl+K</kbd></span>
                </div>
            </div>
        `;
        document.body.appendChild(wrap);

        const input = wrap.querySelector('#sc-cmd-input');
        const resBox = wrap.querySelector('#sc-cmd-results');
        let activeIdx = 0;
        let currentItems = [];
        let searchTimer = null;

        const close = () => wrap.remove();
        wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });

        function renderItems(items) {
            currentItems = items;
            activeIdx = 0;
            if (!items.length) {
                resBox.innerHTML = '<div class="py-8 text-center text-xs text-gray-400">一致する動画やメニューが見つかりませんでした</div>';
                return;
            }
            resBox.innerHTML = items.map((it, idx) => `
                <button type="button" data-cmd-idx="${idx}" class="w-full text-left flex items-center gap-3 px-3 py-2 rounded-xl transition-colors ${idx === 0 ? 'bg-sky-500/20 text-white' : 'hover:bg-white/10 text-gray-200'}">
                    ${it.thumb
                        ? `<img src="${it.thumb}" loading="lazy" decoding="async" onerror="this.src='/video/default_thumb.jpg'" class="w-14 aspect-video rounded-md object-cover bg-black shrink-0">`
                        : `<span class="w-8 h-8 rounded-lg bg-white/10 flex items-center justify-center text-sky-400 text-xs shrink-0"><i class="fas ${it.icon || 'fa-arrow-right'}"></i></span>`
                    }
                    <div class="min-w-0 flex-1">
                        <div class="text-xs font-bold truncate">${escapeHtml(it.label)}</div>
                        <div class="text-[10px] text-gray-400 truncate">${escapeHtml(it.sub || '')}</div>
                    </div>
                    ${it.badge ? `<span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/10 text-sky-300 shrink-0">${escapeHtml(it.badge)}</span>` : ''}
                </button>
            `).join('');

            resBox.querySelectorAll('[data-cmd-idx]').forEach(btn => {
                btn.addEventListener('click', () => activateItem(Number(btn.dataset.cmdIdx)));
            });
        }

        function highlightActive() {
            resBox.querySelectorAll('[data-cmd-idx]').forEach((btn, i) => {
                btn.className = `w-full text-left flex items-center gap-3 px-3 py-2 rounded-xl transition-colors ${i === activeIdx ? 'bg-sky-500/20 text-white' : 'hover:bg-white/10 text-gray-200'}`;
                if (i === activeIdx) btn.scrollIntoView({ block: 'nearest' });
            });
        }

        function activateItem(idx) {
            const it = currentItems[idx];
            if (!it) return;
            close();
            if (typeof it.action === 'function') it.action();
            else if (it.href) {
                const sh = getParentWatchShell() || (window.__scWatchShell && typeof window.__scWatchShell.navigateFrame === 'function' ? window.__scWatchShell : null);
                if (sh) sh.navigateFrame(it.href);
                else window.location.href = it.href;
            }
        }

        renderItems(shortcuts);
        setTimeout(() => input.focus(), 10);

        input.addEventListener('input', () => {
            const q = input.value.trim();
            if (searchTimer) clearTimeout(searchTimer);
            if (!q) { renderItems(shortcuts); return; }

            const matchedNav = shortcuts.filter(s => (s.label + ' ' + s.sub).toLowerCase().includes(q.toLowerCase()));
            searchTimer = setTimeout(async () => {
                try {
                    const maxR = encodeURIComponent(getMaxRatingPref());
                    const [vRes, tRes] = await Promise.all([
                        fetch(`/video/api/search/suggest?q=${encodeURIComponent(q)}&maxRating=${maxR}`).then(r => r.ok ? r.json() : []).catch(() => []),
                        fetch(`/video/api/search/transcript?q=${encodeURIComponent(q)}`).then(r => r.ok ? r.json() : []).catch(() => [])
                    ]);
                    const items = [];
                    (Array.isArray(vRes) ? vRes : []).slice(0, 6).forEach(v => {
                        items.push({
                            label: v.title || '無題',
                            sub: `${v.category || 'movie'} · ${(v.views || 0).toLocaleString()}回視聴`,
                            thumb: getCardThumbUrl(v.id, v.thumbnail),
                            badge: '動画',
                            href: `/video/watch.html?id=${encodeURIComponent(v.id)}`
                        });
                    });
                    (Array.isArray(tRes) ? tRes : []).slice(0, 3).forEach(c => {
                        const m = Math.floor((c.start_sec || 0) / 60);
                        const s = Math.floor((c.start_sec || 0) % 60);
                        items.push({
                            label: `「${c.text}」`,
                            sub: `${c.video_title || c.video_id}`,
                            icon: 'fa-closed-captioning',
                            badge: `${m}:${String(s).padStart(2, '0')}`,
                            href: `/video/watch.html?id=${encodeURIComponent(c.video_id)}&t=${Number(c.start_sec) || 0}`
                        });
                    });
                    matchedNav.forEach(s => items.push(s));
                    items.push({
                        label: `「${q}」のすべての検索結果を見る`,
                        sub: '詳細検索ページへ移動',
                        icon: 'fa-search',
                        href: `/video/search.html?q=${encodeURIComponent(q)}`
                    });
                    renderItems(items);
                } catch (e) {
                    renderItems(matchedNav);
                }
            }, 150);
        });

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { e.preventDefault(); close(); }
            else if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (currentItems.length) { activeIdx = (activeIdx + 1) % currentItems.length; highlightActive(); }
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (currentItems.length) { activeIdx = (activeIdx - 1 + currentItems.length) % currentItems.length; highlightActive(); }
            } else if (e.key === 'Enter') {
                e.preventDefault();
                if (currentItems.length) activateItem(activeIdx);
                else if (input.value.trim()) {
                    close();
                    const qUrl = `/video/search.html?q=${encodeURIComponent(input.value.trim())}`;
                    const sh = getParentWatchShell() || (window.__scWatchShell && typeof window.__scWatchShell.navigateFrame === 'function' ? window.__scWatchShell : null);
                    if (sh) sh.navigateFrame(qUrl);
                    else window.location.href = qUrl;
                }
            }
        });
    }

    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            openQuickCommandPalette();
            return;
        }
        const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
        if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && tag !== 'input' && tag !== 'textarea' && tag !== 'select' && !(e.target && e.target.isContentEditable)) {
            const pageSearch = document.getElementById('search-input') || document.getElementById('global-search-input');
            if (pageSearch && pageSearch.offsetParent !== null) {
                e.preventDefault();
                pageSearch.focus();
                pageSearch.select();
            } else {
                e.preventDefault();
                openQuickCommandPalette();
            }
        }
    });

    // ==========================================
    // ホーム・一覧画面移動中の Watch Party セッション継続 & フローティングバー
    // ==========================================
    function initGlobalWatchPartyKeeper() {
        // 視聴ページ自身では watch.html の本体が接続管理するためスキップ
        if (/\/watch\.html(?:$|\?)/.test(window.location.pathname)) return;
        let session = null;
        try {
            const raw = sessionStorage.getItem('sc_active_watch_party_v1');
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && parsed.roomId && (Date.now() - (parsed.ts || 0)) < 6 * 3600 * 1000) {
                    session = parsed;
                }
            }
        } catch (e) {}
        if (!session || !session.roomId) return;

        let clientId = '';
        try {
            clientId = sessionStorage.getItem('sc_wp_client_id_v1') || '';
            if (!clientId) {
                clientId = 'c_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
                sessionStorage.setItem('sc_wp_client_id_v1', clientId);
            }
        } catch (e) {
            clientId = 'c_' + Math.random().toString(36).slice(2, 10);
        }

        const roomId = session.roomId;
        let lastVideoId = session.videoId || '';
        let isHost = false;
        let memberCount = 1;
        let ws = null;
        let intentionalLeave = false;
        let reconnTimer = null;

        const bar = document.createElement('div');
        bar.id = 'sc-global-wp-bar';
        bar.className = 'fixed bottom-16 md:bottom-4 right-3 sm:right-4 z-[90] max-w-sm bg-[#0f172a]/95 border border-[#0ea5e9]/45 text-white rounded-2xl shadow-2xl px-3.5 py-2.5 backdrop-blur-xl text-xs flex flex-col gap-2';
        bar.innerHTML = `
            <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2 min-w-0">
                    <span class="w-2 h-2 rounded-full bg-emerald-400 shrink-0"></span>
                    <span class="font-bold truncate">Watch Party 継続中</span>
                    <span id="sc-gwp-badge" class="text-[10px] font-mono px-1.5 py-0.5 rounded-full bg-sky-500/20 text-sky-300 shrink-0">接続中</span>
                </div>
            </div>
            <p id="sc-gwp-hint" class="text-[11px] text-gray-300 leading-snug">別の動画を選ぶと全員その動画へ移動します。</p>
            <div class="flex items-center gap-1.5">
                <a id="sc-gwp-return" href="/video/watch.html?id=${encodeURIComponent(lastVideoId)}&party=${encodeURIComponent(roomId)}" class="flex-1 text-center px-3 py-1.5 rounded-xl bg-[#0ea5e9] hover:bg-[#0284c7] text-white font-bold text-[11px] transition-colors">
                    <i class="fas fa-play mr-1"></i>視聴へ戻る
                </a>
                <button type="button" id="sc-gwp-leave" class="px-3 py-1.5 rounded-xl bg-red-500/20 hover:bg-red-500/30 text-red-300 font-bold text-[11px] transition-colors">退出</button>
            </div>
        `;
        document.body.appendChild(bar);

        const updateBarUI = () => {
            const badge = document.getElementById('sc-gwp-badge');
            const hint = document.getElementById('sc-gwp-hint');
            const ret = document.getElementById('sc-gwp-return');
            if (badge) badge.textContent = `${isHost ? 'ホスト' : 'ゲスト'} · ${memberCount}人`;
            if (hint) {
                hint.textContent = isHost
                    ? '別の動画を開くと全員移動します。'
                    : 'Watch Party に参加中です。';
            }
            if (ret && lastVideoId) {
                ret.href = `/video/watch.html?id=${encodeURIComponent(lastVideoId)}&party=${encodeURIComponent(roomId)}`;
            }
        };

        const leaveBtn = document.getElementById('sc-gwp-leave');
        if (leaveBtn) {
            leaveBtn.onclick = () => {
                intentionalLeave = true;
                if (reconnTimer) clearTimeout(reconnTimer);
                try { sessionStorage.removeItem('sc_active_watch_party_v1'); } catch (e) {}
                if (ws && ws.readyState === WebSocket.OPEN) {
                    try { ws.send(JSON.stringify({ type: 'party_leave' })); } catch (e) {}
                }
                if (ws) { try { ws.close(); } catch (e) {} }
                bar.remove();
            };
        }

        let myMemberId = null;
        const connect = () => {
            if (intentionalLeave) return;
            const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
            const sock = new WebSocket(`${proto}//${location.host}/video/ws`);
            ws = sock;
            sock.onopen = () => {
                let hostToken = '';
                try { hostToken = sessionStorage.getItem(`sc_wp_host_${roomId}`) || ''; } catch (e) {}
                sock.send(JSON.stringify({
                    type: 'party_join',
                    roomId,
                    clientId,
                    hostToken,
                    browsing: true,
                    videoId: lastVideoId
                }));
            };
            sock.onmessage = (ev) => {
                try {
                    const msg = JSON.parse(ev.data);
                    if (msg.type === 'party_welcome') {
                        myMemberId = msg.memberId || null;
                        isHost = Boolean(msg.isHost);
                        if (isHost && msg.hostToken) {
                            try { sessionStorage.setItem(`sc_wp_host_${roomId}`, msg.hostToken); } catch (e) {}
                        }
                        if (msg.videoId) lastVideoId = msg.videoId;
                        updateBarUI();
                    } else if (msg.type === 'party_promoted') {
                        isHost = true;
                        if (msg.hostToken) {
                            try { sessionStorage.setItem(`sc_wp_host_${roomId}`, msg.hostToken); } catch (e) {}
                        }
                        updateBarUI();
                    } else if (msg.type === 'party_members') {
                        memberCount = msg.count || 1;
                        if (msg.videoId) lastVideoId = msg.videoId;
                        isHost = Boolean(msg.hostMemberId && myMemberId && msg.hostMemberId === myMemberId);
                        updateBarUI();
                    } else if (msg.type === 'party_sync' && msg.videoId) {
                        lastVideoId = msg.videoId;
                        try {
                            sessionStorage.setItem('sc_active_watch_party_v1', JSON.stringify({ roomId, videoId: lastVideoId, ts: Date.now() }));
                        } catch (e) {}
                        updateBarUI();
                    }
                } catch (e) {}
            };
            sock.onclose = () => {
                if (!intentionalLeave && ws === sock) {
                    reconnTimer = setTimeout(connect, 2000);
                }
            };
        };
        connect();
    }

    // ==========================================
    // 共通: 通信エラー誤表示防止 Fetch ヘルパー & 全画面サイズ対応レスポンシブ基盤
    // ==========================================
    let scPageUnloading = false;
    window.addEventListener('beforeunload', () => { scPageUnloading = true; });
    window.addEventListener('pagehide', () => { scPageUnloading = true; });

    async function scSafeFetchJson(url, options = {}) {
        try {
            const res = await fetch(url, options);
            const rawText = await res.text();
            let data = {};
            if (rawText) {
                try { data = JSON.parse(rawText); } catch (e) { data = {}; }
            }
            if (res.ok) {
                return { ok: true, status: res.status, data, error: null, aborted: false, maybeBackgroundRunning: false };
            }
            // 502/504 はプロキシ応答タイムアウトの可能性が高く、裏で処理が継続しているケースを明確に区別
            if (res.status === 502 || res.status === 503 || res.status === 504) {
                return {
                    ok: false,
                    status: res.status,
                    data,
                    aborted: false,
                    maybeBackgroundRunning: true,
                    error: 'サーバー応答に時間がかかっています。裏側で処理が継続している場合があります。少し待ってから更新してください。'
                };
            }
            return {
                ok: false,
                status: res.status,
                data,
                aborted: false,
                maybeBackgroundRunning: false,
                error: (data && data.error) || `エラーが発生しました (HTTP ${res.status})`
            };
        } catch (err) {
            if (scPageUnloading || (err && err.name === 'AbortError')) {
                return { ok: false, status: 0, data: {}, aborted: true, maybeBackgroundRunning: false, error: '' };
            }
            return {
                ok: false,
                status: 0,
                data: {},
                aborted: false,
                maybeBackgroundRunning: false,
                error: 'サーバーに接続できませんでした。通信状況を確認してください。'
            };
        }
    }

    function injectGlobalResponsiveStyles() {
        if (!document.getElementById('sc-unified-ui-css')) {
            const link = document.createElement('link');
            link.id = 'sc-unified-ui-css';
            link.rel = 'stylesheet';
            link.href = '/video/streamcast-ui.css?v=4';
            document.head.appendChild(link);
        }
        if (document.getElementById('sc-global-responsive-css')) return;
        const style = document.createElement('style');
        style.id = 'sc-global-responsive-css';
        style.textContent = `
            html, body { overflow-x: clip; }
            /* TV / キーボード操作時の明瞭なフォーカス枠 */
            :focus-visible {
                outline: 2px solid #0ea5e9;
                outline-offset: 2px;
            }
            button, a, input, select, textarea { scroll-margin-top: 84px; scroll-margin-bottom: 84px; }
            /* スマホ下部セーフエリア対応 */
            @media (max-width: 767px) {
                body { padding-bottom: env(safe-area-inset-bottom, 0px); }
                .fixed.inset-0 > div { max-height: 90dvh; }
            }
            /* ウルトラワイド / 4K / TV 大画面で横に伸びすぎないよう中央最適化 (複数子divのflexヘッダーを崩さない) */
            @media (min-width: 2048px) {
                body > main,
                #main-content {
                    max-width: 1920px !important;
                    margin-left: auto !important;
                    margin-right: auto !important;
                }
            }
            /* 10ft TV 環境向けの可読性微調整 (通常のPC高解像度モニタには適用しない) */
            @media (min-width: 1920px) and (pointer: coarse), (min-width: 3200px) {
                html { font-size: 17px; }
            }
        `;
        document.head.appendChild(style);
    }

    // ==========================================
    // グローバル右下ミニプレイヤー (他ページ遷移中も動画・ライブを継続再生)
    // ==========================================
    const SC_MINI_PLAYER_KEY = 'sc_mini_player_state_v1';

    function formatMiniTime(sec) {
        const s = Math.max(0, Math.floor(Number(sec) || 0));
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const r = s % 60;
        if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
        return `${m}:${String(r).padStart(2, '0')}`;
    }

    function loadHlsScriptForMiniPlayer() {
        return new Promise((resolve) => {
            if (window.Hls) return resolve(window.Hls);
            const existing = document.querySelector('script[data-sc-hls-loader="1"]');
            if (existing) {
                existing.addEventListener('load', () => resolve(window.Hls || null), { once: true });
                existing.addEventListener('error', () => resolve(null), { once: true });
                return;
            }
            const s = document.createElement('script');
            s.src = '/video/vendor/hls.min.js';
            s.async = true;
            s.dataset.scHlsLoader = '1';
            s.onload = () => resolve(window.Hls || null);
            s.onerror = () => resolve(null);
            document.head.appendChild(s);
        });
    }

    function injectMiniPlayerStyles() {
        if (document.getElementById('sc-mini-player-css')) return;
        const style = document.createElement('style');
        style.id = 'sc-mini-player-css';
        style.textContent = `
            @keyframes scMiniSlideUp {
                from { opacity: 0; transform: translateY(16px) scale(0.97); }
                to { opacity: 1; transform: translateY(0) scale(1); }
            }
            #sc-mini-player {
                position: fixed;
                right: 18px;
                bottom: 18px;
                width: 348px;
                max-width: calc(100vw - 24px);
                z-index: 9500;
                background: rgba(11, 16, 28, 0.94);
                border: 1px solid rgba(255, 255, 255, 0.14);
                border-radius: 14px;
                box-shadow: 0 20px 50px rgba(0, 0, 0, 0.78), 0 0 0 1px rgba(255, 255, 255, 0.04) inset;
                backdrop-filter: blur(18px) saturate(160%);
                -webkit-backdrop-filter: blur(18px) saturate(160%);
                overflow: hidden;
                color: #fff;
                font-family: "Noto Sans JP", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                animation: scMiniSlideUp 0.22s ease-out;
                transition: width 0.2s ease, transform 0.2s ease;
                user-select: none;
            }
            #sc-mini-player[data-size="lg"] { width: 448px; }
            #sc-mini-player[data-collapsed="1"] { width: 320px; }
            #sc-mini-player[data-collapsed="1"] .sc-mp-stage { display: none !important; }
            .sc-mp-stage {
                position: relative;
                width: 100%;
                aspect-ratio: 16 / 9;
                background: #000;
                overflow: hidden;
            }
            .sc-mp-video {
                width: 100%;
                height: 100%;
                object-fit: contain;
                display: block;
                background: #000;
            }
            .sc-mp-music-bg {
                position: absolute;
                inset: 0;
                display: none;
                align-items: center;
                justify-content: center;
                background-size: cover;
                background-position: center;
            }
            #sc-mini-player[data-music="1"] .sc-mp-music-bg { display: flex; }
            .sc-mp-music-bg::before {
                content: "";
                position: absolute;
                inset: 0;
                background: rgba(5, 10, 20, 0.72);
                backdrop-filter: blur(16px);
            }
            .sc-mp-music-cover {
                position: relative;
                z-index: 1;
                width: 78px;
                height: 78px;
                border-radius: 12px;
                object-fit: cover;
                border: 1px solid rgba(255,255,255,0.2);
                box-shadow: 0 10px 26px rgba(0,0,0,0.6);
            }
            .sc-mp-overlay {
                position: absolute;
                inset: 0;
                background: linear-gradient(180deg, rgba(0,0,0,0.62) 0%, rgba(0,0,0,0.12) 42%, rgba(0,0,0,0.12) 60%, rgba(0,0,0,0.68) 100%);
                opacity: 0;
                transition: opacity 0.16s ease;
                display: flex;
                flex-direction: column;
                justify-content: space-between;
                padding: 8px;
                z-index: 4;
            }
            .sc-mp-stage:hover .sc-mp-overlay,
            .sc-mp-stage:focus-within .sc-mp-overlay,
            #sc-mini-player[data-paused="1"] .sc-mp-overlay,
            #sc-mini-player[data-touch-open="1"] .sc-mp-overlay {
                opacity: 1;
            }
            .sc-mp-top-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
            }
            .sc-mp-live-pill {
                display: inline-flex;
                align-items: center;
                gap: 5px;
                background: #dc2626;
                color: #fff;
                font-size: 10px;
                font-weight: 800;
                padding: 2px 7px;
                border-radius: 5px;
                letter-spacing: 0.04em;
            }
            .sc-mp-open-pill {
                display: inline-flex;
                align-items: center;
                gap: 5px;
                background: rgba(0,0,0,0.65);
                color: #e5e7eb;
                border: 1px solid rgba(255,255,255,0.18);
                font-size: 11px;
                font-weight: 700;
                padding: 3px 9px;
                border-radius: 999px;
                cursor: pointer;
                transition: background 0.15s ease, color 0.15s ease;
            }
            .sc-mp-open-pill:hover { background: #00a8e1; color: #000; border-color: #00a8e1; }
            .sc-mp-icon-btn {
                width: 28px;
                height: 28px;
                border-radius: 999px;
                background: rgba(0,0,0,0.58);
                color: #e5e7eb;
                border: 1px solid rgba(255,255,255,0.12);
                display: inline-flex;
                align-items: center;
                justify-content: center;
                font-size: 12px;
                cursor: pointer;
                transition: background 0.15s ease, color 0.15s ease, transform 0.1s ease;
            }
            .sc-mp-icon-btn:hover { background: rgba(255,255,255,0.22); color: #fff; }
            .sc-mp-icon-btn:active { transform: scale(0.92); }
            .sc-mp-center-row {
                display: flex;
                align-items: center;
                justify-content: center;
                gap: 14px;
            }
            .sc-mp-play-big {
                width: 44px;
                height: 44px;
                border-radius: 999px;
                background: rgba(0, 168, 225, 0.92);
                color: #fff;
                border: none;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                font-size: 16px;
                cursor: pointer;
                box-shadow: 0 8px 22px rgba(0,0,0,0.55);
                transition: transform 0.12s ease, background 0.15s ease;
            }
            .sc-mp-play-big:hover { background: #1a98ff; transform: scale(1.06); }
            .sc-mp-skip-btn {
                width: 32px;
                height: 32px;
                border-radius: 999px;
                background: rgba(0,0,0,0.62);
                color: #fff;
                border: 1px solid rgba(255,255,255,0.18);
                display: inline-flex;
                align-items: center;
                justify-content: center;
                font-size: 11px;
                font-weight: 700;
                cursor: pointer;
            }
            .sc-mp-skip-btn:hover { background: rgba(255,255,255,0.2); }
            .sc-mp-unmute-btn {
                position: absolute;
                left: 8px;
                bottom: 12px;
                z-index: 6;
                display: none;
                align-items: center;
                gap: 6px;
                background: rgba(0,0,0,0.85);
                border: 1px solid rgba(0, 168, 225, 0.65);
                color: #fff;
                font-size: 11px;
                font-weight: 700;
                padding: 5px 10px;
                border-radius: 999px;
                cursor: pointer;
                box-shadow: 0 6px 18px rgba(0,0,0,0.6);
            }
            .sc-mp-unmute-btn.show { display: inline-flex; }
            .sc-mp-ended-box {
                position: absolute;
                inset: 0;
                z-index: 7;
                background: rgba(5, 10, 20, 0.86);
                backdrop-filter: blur(6px);
                display: none;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                gap: 8px;
                padding: 12px;
                text-align: center;
            }
            .sc-mp-ended-box.show { display: flex; }
            .sc-mp-seek-wrap {
                position: absolute;
                left: 0;
                right: 0;
                bottom: 0;
                height: 12px;
                display: flex;
                align-items: flex-end;
                cursor: pointer;
                z-index: 5;
            }
            .sc-mp-seek-track {
                width: 100%;
                height: 3px;
                background: rgba(255,255,255,0.22);
                transition: height 0.12s ease;
                position: relative;
            }
            .sc-mp-seek-wrap:hover .sc-mp-seek-track { height: 6px; }
            .sc-mp-seek-fill {
                height: 100%;
                width: 0%;
                background: #00a8e1;
                transition: width 0.1s linear;
            }
            .sc-mp-footer {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                padding: 8px 10px;
                background: rgba(15, 23, 42, 0.72);
                border-top: 1px solid rgba(255,255,255,0.07);
            }
            .sc-mp-thumb-mini {
                display: none;
                width: 52px;
                aspect-ratio: 16 / 9;
                border-radius: 6px;
                object-fit: cover;
                background: #000;
                flex-shrink: 0;
                cursor: pointer;
            }
            #sc-mini-player[data-collapsed="1"] .sc-mp-thumb-mini { display: block; }
            .sc-mp-meta {
                min-width: 0;
                flex: 1;
                cursor: pointer;
            }
            .sc-mp-title {
                font-size: 12px;
                font-weight: 700;
                color: #fff;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                line-height: 1.3;
            }
            .sc-mp-meta:hover .sc-mp-title { color: #38bdf8; }
            .sc-mp-sub {
                font-size: 10px;
                color: #9ca3af;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                margin-top: 2px;
                display: flex;
                align-items: center;
                gap: 6px;
            }
            .sc-mp-actions {
                display: flex;
                align-items: center;
                gap: 4px;
                flex-shrink: 0;
            }
            .sc-mp-foot-btn {
                width: 28px;
                height: 28px;
                border-radius: 8px;
                background: rgba(255,255,255,0.07);
                color: #d1d5db;
                border: none;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                font-size: 12px;
                cursor: pointer;
                transition: background 0.15s ease, color 0.15s ease;
            }
            .sc-mp-foot-btn:hover { background: rgba(255,255,255,0.18); color: #fff; }
            .sc-mp-foot-btn.sc-mp-close:hover { background: rgba(239,68,68,0.28); color: #fca5a5; }
            .sc-mp-top-progress {
                display: none;
                position: absolute;
                top: 0;
                left: 0;
                right: 0;
                height: 2.5px;
                background: rgba(255,255,255,0.15);
                z-index: 8;
            }
            .sc-mp-top-progress-fill {
                height: 100%;
                width: 0%;
                background: #00a8e1;
            }
            #sc-mini-player[data-collapsed="1"] .sc-mp-top-progress { display: block; }
            @media (max-width: 767px) {
                #sc-mini-player {
                    left: 10px;
                    right: 10px;
                    bottom: 72px;
                    width: auto !important;
                    max-width: none;
                    border-radius: 12px;
                }
                #sc-mini-player.sc-mp-no-bnav { bottom: 14px; }
                #sc-mini-player:not([data-mobile-expanded="1"]) {
                    display: flex;
                    align-items: stretch;
                    height: 60px;
                }
                #sc-mini-player:not([data-mobile-expanded="1"]) .sc-mp-top-progress { display: block; }
                #sc-mini-player:not([data-mobile-expanded="1"]) .sc-mp-stage {
                    width: 98px;
                    height: 60px;
                    aspect-ratio: auto;
                    flex-shrink: 0;
                }
                #sc-mini-player:not([data-mobile-expanded="1"]) .sc-mp-overlay,
                #sc-mini-player:not([data-mobile-expanded="1"]) .sc-mp-seek-wrap,
                #sc-mini-player:not([data-mobile-expanded="1"]) #sc-mp-mute-foot,
                #sc-mini-player:not([data-mobile-expanded="1"]) #sc-mp-open-foot {
                    display: none !important;
                }
                #sc-mini-player:not([data-mobile-expanded="1"]) .sc-mp-unmute-btn {
                    left: 4px;
                    bottom: 4px;
                    padding: 2px 6px;
                    font-size: 9px;
                }
                #sc-mini-player:not([data-mobile-expanded="1"]) .sc-mp-footer {
                    flex: 1;
                    min-width: 0;
                    border-top: none;
                    padding: 6px 8px;
                    gap: 6px;
                }
                #sc-mini-player:not([data-mobile-expanded="1"]) .sc-mp-foot-btn {
                    width: 30px;
                    height: 30px;
                }
                #sc-mini-player:not([data-mobile-expanded="1"]) .sc-mp-thumb-mini { display: none !important; }
                #sc-mini-player .sc-mp-pc-only { display: none !important; }
            }
        `;
        document.head.appendChild(style);
    }

    function initGlobalMiniPlayer() {
        const path = window.location.pathname || '';
        if (/\/(?:watch|shorts|login|register)\.html(?:$|\?)/.test(path)) return;
        if (document.getElementById('sc-mini-player')) return;

        let state = null;
        try {
            const raw = sessionStorage.getItem(SC_MINI_PLAYER_KEY);
            if (!raw) return;
            const parsed = JSON.parse(raw);
            if (!parsed || (!parsed.hlsUrl && !parsed.audioUrl)) return;
            if (Date.now() - (parsed.savedAt || 0) > 4 * 3600 * 1000) {
                sessionStorage.removeItem(SC_MINI_PLAYER_KEY);
                return;
            }
            if (!parsed.playing && !parsed.forceOpen) return;
            state = parsed;
        } catch (e) {
            return;
        }

        injectMiniPlayerStyles();

        // Watch Party バーが右下にいる場合は左下へ避けて重なりを防止
        const wpBar = document.getElementById('sc-global-wp-bar');
        if (wpBar) {
            wpBar.style.right = 'auto';
            wpBar.style.left = '12px';
        }

        const hasBottomNav = Boolean(document.querySelector('nav.fixed.bottom-0'));
        const root = document.createElement('div');
        root.id = 'sc-mini-player';
        if (!hasBottomNav) root.classList.add('sc-mp-no-bnav');
        if (state.isMusicMode) root.dataset.music = '1';
        if (state.collapsed) root.dataset.collapsed = '1';
        if (state.size === 'lg') root.dataset.size = 'lg';
        if (!state.playing) root.dataset.paused = '1';

        const safeTitle = escapeHtml(state.title || '再生中');
        const safeUploader = escapeHtml(state.uploader || '');
        const safeThumb = escapeHtml(state.thumbnail || '/video/default_thumb.jpg');
        const isLive = Boolean(state.isLive);

        root.innerHTML = `
            <div class="sc-mp-top-progress"><div id="sc-mp-top-fill" class="sc-mp-top-progress-fill"></div></div>
            <div class="sc-mp-stage" id="sc-mp-stage">
                <video id="sc-mp-video" class="sc-mp-video" playsinline preload="auto" poster="${safeThumb}"></video>
                <div class="sc-mp-music-bg" style="background-image:url('${safeThumb}')">
                    <img src="${safeThumb}" alt="" class="sc-mp-music-cover" onerror="this.src='/video/default_thumb.jpg'">
                </div>
                <div class="sc-mp-overlay" id="sc-mp-overlay">
                    <div class="sc-mp-top-row">
                        ${isLive
                            ? '<span class="sc-mp-live-pill"><span style="width:6px;height:6px;border-radius:999px;background:#fff;display:inline-block;"></span>LIVE</span>'
                            : '<button type="button" class="sc-mp-open-pill" id="sc-mp-open-top" title="視聴ページに戻る"><i class="fas fa-arrow-up-right-from-square"></i><span>視聴ページへ</span></button>'
                        }
                        <div style="display:flex;align-items:center;gap:4px;">
                            <button type="button" class="sc-mp-icon-btn sc-mp-pc-only" id="sc-mp-size-btn" title="サイズ切替"><i class="fas fa-up-right-and-down-left-from-center"></i></button>
                            <button type="button" class="sc-mp-icon-btn sc-mp-pc-only" id="sc-mp-collapse-top" title="バー表示に折りたたむ"><i class="fas fa-chevron-down"></i></button>
                            <button type="button" class="sc-mp-icon-btn" id="sc-mp-close-top" title="閉じる"><i class="fas fa-times"></i></button>
                        </div>
                    </div>
                    <div class="sc-mp-center-row">
                        ${isLive ? '' : '<button type="button" class="sc-mp-skip-btn" id="sc-mp-back10" title="10秒戻す">-10</button>'}
                        <button type="button" class="sc-mp-play-big" id="sc-mp-play-big" title="再生 / 一時停止"><i class="fas fa-pause"></i></button>
                        ${isLive ? '' : '<button type="button" class="sc-mp-skip-btn" id="sc-mp-fwd10" title="10秒進む">+10</button>'}
                    </div>
                    <div style="height:4px;"></div>
                </div>
                <button type="button" class="sc-mp-unmute-btn" id="sc-mp-unmute-btn">
                    <i class="fas fa-volume-xmark" style="color:#38bdf8;"></i><span>音声をオンにする</span>
                </button>
                <div class="sc-mp-ended-box" id="sc-mp-ended-box">
                    <div style="font-size:12px;font-weight:700;color:#e5e7eb;">再生が終了しました</div>
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:center;">
                        <button type="button" id="sc-mp-replay-btn" style="padding:5px 12px;border-radius:999px;background:rgba(255,255,255,0.14);color:#fff;border:1px solid rgba(255,255,255,0.2);font-size:11px;font-weight:700;cursor:pointer;"><i class="fas fa-rotate-left" style="margin-right:4px;"></i>もう一度</button>
                        ${state.nextVideo && state.nextVideo.id ? '<button type="button" id="sc-mp-next-btn" style="padding:5px 12px;border-radius:999px;background:#00a8e1;color:#000;border:none;font-size:11px;font-weight:800;cursor:pointer;"><i class="fas fa-forward-step" style="margin-right:4px;"></i>次の動画へ</button>' : ''}
                    </div>
                </div>
                ${isLive ? '' : '<div class="sc-mp-seek-wrap" id="sc-mp-seek-wrap"><div class="sc-mp-seek-track"><div class="sc-mp-seek-fill" id="sc-mp-seek-fill"></div></div></div>'}
            </div>
            <div class="sc-mp-footer">
                <img src="${safeThumb}" alt="" class="sc-mp-thumb-mini" id="sc-mp-thumb-mini" onerror="this.src='/video/default_thumb.jpg'">
                <div class="sc-mp-meta" id="sc-mp-meta" title="クリックして視聴ページへ戻る">
                    <div class="sc-mp-title">${safeTitle}</div>
                    <div class="sc-mp-sub">
                        ${isLive ? '<span style="color:#f87171;font-weight:700;">● LIVE</span>' : `<span id="sc-mp-time" style="font-family:ui-monospace,monospace;">${formatMiniTime(state.currentTime)} / ${formatMiniTime(state.duration)}</span>`}
                        ${safeUploader ? `<span style="opacity:0.75;overflow:hidden;text-overflow:ellipsis;">${safeUploader}</span>` : ''}
                    </div>
                </div>
                <div class="sc-mp-actions">
                    <button type="button" class="sc-mp-foot-btn" id="sc-mp-play-foot" title="再生 / 一時停止"><i class="fas fa-pause"></i></button>
                    <button type="button" class="sc-mp-foot-btn" id="sc-mp-mute-foot" title="ミュート切替"><i class="fas fa-volume-high"></i></button>
                    <button type="button" class="sc-mp-foot-btn" id="sc-mp-collapse-foot" title="サイズ切替 / 折りたたみ"><i class="fas fa-chevron-down"></i></button>
                    <button type="button" class="sc-mp-foot-btn" id="sc-mp-open-foot" title="視聴ページへ戻る"><i class="fas fa-up-right-from-square"></i></button>
                    <button type="button" class="sc-mp-foot-btn sc-mp-close" id="sc-mp-close-foot" title="閉じる"><i class="fas fa-times"></i></button>
                </div>
            </div>
        `;
        document.body.appendChild(root);

        const video = document.getElementById('sc-mp-video');
        const playBig = document.getElementById('sc-mp-play-big');
        const playFoot = document.getElementById('sc-mp-play-foot');
        const muteFoot = document.getElementById('sc-mp-mute-foot');
        const unmuteBtn = document.getElementById('sc-mp-unmute-btn');
        const endedBox = document.getElementById('sc-mp-ended-box');
        const seekWrap = document.getElementById('sc-mp-seek-wrap');
        const seekFill = document.getElementById('sc-mp-seek-fill');
        const topFill = document.getElementById('sc-mp-top-fill');
        const timeEl = document.getElementById('sc-mp-time');
        const collapseFoot = document.getElementById('sc-mp-collapse-foot');
        const collapseTop = document.getElementById('sc-mp-collapse-top');
        const sizeBtn = document.getElementById('sc-mp-size-btn');

        let hls = null;
        let closed = false;
        let tokenRefreshed = false;
        let mediaRecoverCount = 0;
        let lastServerSaveTs = 0;
        let forcedAutoMute = false;

        const destroyMiniHls = () => {
            if (hls) {
                try { hls.destroy(); } catch (e) {}
                hls = null;
            }
        };

        const persistState = (extra = {}) => {
            if (closed) return;
            try {
                const cur = isLive ? 0 : (isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : (state.currentTime || 0));
                const dur = isLive ? 0 : (isFinite(video.duration) && video.duration > 0 ? video.duration : (state.duration || 0));
                state = Object.assign({}, state, {
                    currentTime: cur,
                    duration: dur,
                    playbackRate: video.playbackRate || state.playbackRate || 1,
                    volume: isFinite(video.volume) ? video.volume : (state.volume ?? 1),
                    muted: forcedAutoMute ? Boolean(state.muted) : Boolean(video.muted),
                    playing: !video.paused && !video.ended,
                    forceOpen: true,
                    collapsed: root.dataset.collapsed === '1',
                    size: root.dataset.size === 'lg' ? 'lg' : 'md',
                    savedAt: Date.now()
                }, extra);
                sessionStorage.setItem(SC_MINI_PLAYER_KEY, JSON.stringify(state));
            } catch (e) {}
        };

        const syncProgressToServer = (force = false) => {
            if (closed || isLive || !state.videoId || String(state.videoId).startsWith('live_')) return;
            const now = Date.now();
            if (!force && now - lastServerSaveTs < 10000) return;
            const token = localStorage.getItem('token');
            if (!token) return;
            const pos = Number(video.currentTime) || 0;
            const dur = isFinite(video.duration) ? video.duration : (state.duration || 0);
            if (pos <= 3 || (dur > 0 && pos >= dur - 4)) return;
            lastServerSaveTs = now;
            fetch(`/video/api/videos/${encodeURIComponent(state.videoId)}/progress`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`,
                    'X-SC-Device-Id': scGetDeviceId(),
                    'X-SC-Session-Id': scGetTabSessionId()
                },
                credentials: 'same-origin',
                body: JSON.stringify({ position: pos, deviceId: scGetDeviceId(), sessionId: scGetTabSessionId() }),
                keepalive: true
            }).catch(() => {});
        };

        const updatePlayMuteUI = () => {
            const isPaused = video.paused || video.ended;
            root.dataset.paused = isPaused ? '1' : '0';
            const playIcon = isPaused ? 'fas fa-play' : 'fas fa-pause';
            if (playBig) playBig.innerHTML = `<i class="${playIcon}"></i>`;
            if (playFoot) playFoot.innerHTML = `<i class="${playIcon}"></i>`;
            const isMuted = video.muted || video.volume === 0;
            if (muteFoot) muteFoot.innerHTML = `<i class="${isMuted ? 'fas fa-volume-xmark' : 'fas fa-volume-high'}"></i>`;
            if (unmuteBtn) unmuteBtn.classList.toggle('show', !isPaused && video.muted && forcedAutoMute);
            if (endedBox) endedBox.classList.toggle('show', Boolean(video.ended));
        };

        const updateCollapseIcon = () => {
            const isMobile = window.innerWidth < 768;
            const ico = isMobile
                ? (root.dataset.mobileExpanded === '1' ? 'fas fa-chevron-down' : 'fas fa-chevron-up')
                : (root.dataset.collapsed === '1' ? 'fas fa-chevron-up' : 'fas fa-chevron-down');
            if (collapseFoot) collapseFoot.innerHTML = `<i class="${ico}"></i>`;
        };
        updateCollapseIcon();

        const updateProgressUI = () => {
            if (isLive) return;
            const cur = isFinite(video.currentTime) ? video.currentTime : (state.currentTime || 0);
            const dur = isFinite(video.duration) && video.duration > 0 ? video.duration : (state.duration || 0);
            const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
            if (seekFill) seekFill.style.width = `${pct.toFixed(2)}%`;
            if (topFill) topFill.style.width = `${pct.toFixed(2)}%`;
            if (timeEl) timeEl.textContent = `${formatMiniTime(cur)} / ${formatMiniTime(dur)}`;
        };

        const openFullWatchPage = (overrideVideoId = null) => {
            persistState();
            syncProgressToServer(true);
            if (overrideVideoId) {
                const u = new URL('/video/watch.html', window.location.origin);
                u.searchParams.set('id', overrideVideoId);
                if (state.listId) u.searchParams.set('list', state.listId);
                if (state.shuffle) u.searchParams.set('shuffle', '1');
                if (state.party) u.searchParams.set('party', state.party);
                u.searchParams.set('autoplay', '1');
                u.searchParams.set('from_mini', '1');
                window.location.href = u.pathname + u.search;
                return;
            }
            const base = state.watchUrl || (isLive ? `/video/watch.html?live=1&stream=${encodeURIComponent(state.liveStreamId || '')}` : `/video/watch.html?id=${encodeURIComponent(state.videoId)}`);
            const u = new URL(base, window.location.origin);
            if (!isLive && isFinite(video.currentTime) && video.currentTime > 0) {
                u.searchParams.set('t', String(Math.floor(video.currentTime)));
            }
            u.searchParams.set('autoplay', (!video.paused && !video.ended) ? '1' : '0');
            u.searchParams.set('from_mini', '1');
            window.location.href = u.pathname + u.search;
        };

        const closeMiniPlayer = () => {
            closed = true;
            syncProgressToServer(true);
            try { video.pause(); } catch (e) {}
            destroyMiniHls();
            try { sessionStorage.removeItem(SC_MINI_PLAYER_KEY); } catch (e) {}
            root.remove();
            if (wpBar) {
                wpBar.style.left = '';
                wpBar.style.right = '';
            }
        };

        const togglePlay = () => {
            if (video.ended) {
                video.currentTime = 0;
                video.play().catch(() => {});
                return;
            }
            if (video.paused) {
                if (forcedAutoMute) {
                    forcedAutoMute = false;
                    video.muted = Boolean(state.muted);
                }
                video.play().catch(() => {
                    forcedAutoMute = true;
                    video.muted = true;
                    video.play().catch(() => {});
                    updatePlayMuteUI();
                });
            } else {
                video.pause();
            }
        };

        const toggleMute = () => {
            forcedAutoMute = false;
            video.muted = !video.muted;
            if (!video.muted && video.volume === 0) video.volume = 0.7;
            updatePlayMuteUI();
            persistState();
        };

        const toggleCollapse = () => {
            if (window.innerWidth < 768) {
                root.dataset.mobileExpanded = root.dataset.mobileExpanded === '1' ? '0' : '1';
            } else {
                root.dataset.collapsed = root.dataset.collapsed === '1' ? '0' : '1';
                persistState();
            }
            updateCollapseIcon();
        };

        if (playBig) playBig.onclick = (e) => { e.stopPropagation(); togglePlay(); };
        if (playFoot) playFoot.onclick = (e) => { e.stopPropagation(); togglePlay(); };
        if (muteFoot) muteFoot.onclick = (e) => { e.stopPropagation(); toggleMute(); };
        if (unmuteBtn) unmuteBtn.onclick = (e) => {
            e.stopPropagation();
            forcedAutoMute = false;
            video.muted = false;
            if (video.volume === 0) video.volume = 0.8;
            updatePlayMuteUI();
            persistState();
        };
        if (collapseFoot) collapseFoot.onclick = (e) => { e.stopPropagation(); toggleCollapse(); };
        if (collapseTop) collapseTop.onclick = (e) => { e.stopPropagation(); toggleCollapse(); };
        if (sizeBtn) sizeBtn.onclick = (e) => {
            e.stopPropagation();
            root.dataset.size = root.dataset.size === 'lg' ? 'md' : 'lg';
            persistState();
        };

        const back10 = document.getElementById('sc-mp-back10');
        const fwd10 = document.getElementById('sc-mp-fwd10');
        if (back10) back10.onclick = (e) => { e.stopPropagation(); video.currentTime = Math.max(0, (video.currentTime || 0) - 10); updateProgressUI(); persistState(); };
        if (fwd10) fwd10.onclick = (e) => { e.stopPropagation(); video.currentTime = Math.min(video.duration || Infinity, (video.currentTime || 0) + 10); updateProgressUI(); persistState(); };

        const openTop = document.getElementById('sc-mp-open-top');
        const openFoot = document.getElementById('sc-mp-open-foot');
        const metaEl = document.getElementById('sc-mp-meta');
        const thumbMini = document.getElementById('sc-mp-thumb-mini');
        if (openTop) openTop.onclick = (e) => { e.stopPropagation(); openFullWatchPage(); };
        if (openFoot) openFoot.onclick = (e) => { e.stopPropagation(); openFullWatchPage(); };
        if (metaEl) metaEl.onclick = () => openFullWatchPage();
        if (thumbMini) thumbMini.onclick = () => openFullWatchPage();

        const closeTop = document.getElementById('sc-mp-close-top');
        const closeFoot = document.getElementById('sc-mp-close-foot');
        if (closeTop) closeTop.onclick = (e) => { e.stopPropagation(); closeMiniPlayer(); };
        if (closeFoot) closeFoot.onclick = (e) => { e.stopPropagation(); closeMiniPlayer(); };

        const replayBtn = document.getElementById('sc-mp-replay-btn');
        if (replayBtn) replayBtn.onclick = (e) => { e.stopPropagation(); video.currentTime = 0; video.play().catch(() => {}); };
        const nextBtn = document.getElementById('sc-mp-next-btn');
        if (nextBtn && state.nextVideo && state.nextVideo.id) {
            nextBtn.onclick = (e) => { e.stopPropagation(); openFullWatchPage(state.nextVideo.id); };
        }

        const stageEl = document.getElementById('sc-mp-stage');
        if (stageEl) {
            stageEl.onclick = (e) => {
                if (e.target && e.target.closest('button, .sc-mp-seek-wrap')) return;
                if (window.innerWidth < 768 && root.dataset.mobileExpanded !== '1') {
                    openFullWatchPage();
                } else {
                    togglePlay();
                }
            };
        }

        if (seekWrap && !isLive) {
            const seekFromEvent = (ev) => {
                const rect = seekWrap.getBoundingClientRect();
                const clientX = ev.touches ? ev.touches[0].clientX : ev.clientX;
                const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
                const dur = isFinite(video.duration) && video.duration > 0 ? video.duration : (state.duration || 0);
                if (dur > 0) {
                    video.currentTime = ratio * dur;
                    updateProgressUI();
                    persistState();
                }
            };
            seekWrap.addEventListener('click', (e) => { e.stopPropagation(); seekFromEvent(e); });
        }

        video.addEventListener('play', () => { updatePlayMuteUI(); persistState(); });
        video.addEventListener('playing', () => { updatePlayMuteUI(); persistState(); });
        video.addEventListener('pause', () => { updatePlayMuteUI(); persistState(); syncProgressToServer(true); });
        video.addEventListener('ended', () => { updatePlayMuteUI(); persistState({ playing: false }); });
        video.addEventListener('timeupdate', () => { updateProgressUI(); syncProgressToServer(false); });
        video.addEventListener('volumechange', () => { updatePlayMuteUI(); persistState(); });

        const hb = setInterval(() => {
            if (closed) { clearInterval(hb); return; }
            if (!video.paused && !video.ended) persistState();
        }, 1000);

        document.addEventListener('click', (e) => {
            if (closed) return;
            const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
            if (!a) return;
            const href = a.getAttribute('href') || '';
            if (!href || href.startsWith('#') || href.startsWith('javascript:') || a.target === '_blank') return;
            persistState();
            syncProgressToServer(true);
        }, true);
        window.addEventListener('beforeunload', () => { persistState(); syncProgressToServer(true); });
        window.addEventListener('pagehide', () => { persistState(); syncProgressToServer(true); destroyMiniHls(); });

        // 再生開始処理 (音楽モード / HLS.js / ネイティブHLS)
        const startPlayAttempt = () => {
            if (typeof state.volume === 'number' && isFinite(state.volume)) video.volume = Math.max(0, Math.min(1, state.volume));
            video.muted = Boolean(state.muted);
            if (!isLive && typeof state.playbackRate === 'number' && state.playbackRate > 0) {
                video.playbackRate = state.playbackRate;
            }
            if (!state.playing) {
                updatePlayMuteUI();
                return;
            }
            const p = video.play();
            if (p && typeof p.catch === 'function') {
                p.catch(() => {
                    // ブラウザ自動再生ポリシーで音声付き再生がブロックされた場合はミュートで継続しワンタップ解除ボタンを表示
                    forcedAutoMute = true;
                    video.muted = true;
                    video.play().catch(() => {});
                    updatePlayMuteUI();
                });
            }
        };

        const buildMiniStreamUrl = (stTok) => {
            const q = stTok ? `?st=${encodeURIComponent(stTok)}` : '';
            if (state.isMusicMode) {
                const m = String(state.audioUrl || '').match(/\/audio_hls\/([a-z0-9_]+)\/audio\.m3u8/i);
                const tier = m ? m[1] : 'standard';
                return `/video/stream/${encodeURIComponent(state.videoId)}/audio_hls/${tier}/audio.m3u8${q}`;
            }
            return `/video/stream/${encodeURIComponent(state.videoId)}/master.m3u8${q}`;
        };

        const attachStreamUrl = async (url, resumeTime) => {
            if (closed || !url) return;
            destroyMiniHls();
            const isHlsTarget = /\.m3u8(?:$|\?)/i.test(String(url || ''));
            if (state.isMusicMode && state.audioUrl && !isHlsTarget) {
                video.src = state.audioUrl;
                video.addEventListener('loadedmetadata', () => {
                    if (resumeTime > 0 && isFinite(video.duration)) {
                        try { video.currentTime = Math.min(resumeTime, Math.max(0, video.duration - 0.5)); } catch (e) {}
                    }
                    startPlayAttempt();
                }, { once: true });
                return;
            }

            const HlsCtor = await loadHlsScriptForMiniPlayer();
            if (closed) return;
            let miniNonce = state.streamNonce || '';
            // 使い捨てストリームURLは前ページで消費済みの可能性があるため、初回起動時に新チケットを取得
            if (!isLive && !tokenRefreshed && state.videoId && !String(state.videoId).startsWith('live_')) {
                tokenRefreshed = true;
                try {
                    const r = await fetch(`/video/api/videos/${encodeURIComponent(state.videoId)}/stream-ticket`, {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: { 'Content-Type': 'application/json' },
                        body: '{}'
                    });
                    if (r.ok) {
                        const v = await r.json();
                        if (v && v.stream_token) {
                            miniNonce = v.stream_nonce || '';
                            state.streamNonce = miniNonce;
                            url = buildMiniStreamUrl(v.stream_token);
                            if (state.isMusicMode) state.audioUrl = url;
                            else state.hlsUrl = url;
                        }
                    }
                } catch (e) {}
            }
            if (closed) return;
            if (HlsCtor && HlsCtor.isSupported()) {
                const inst = new HlsCtor({
                    enableWorker: true,
                    startPosition: isLive ? -1 : Math.max(0, Number(resumeTime) || 0),
                    capLevelToPlayerSize: true,
                    autoStartLoad: true,
                    maxBufferLength: isLive ? 8 : 18,
                    maxMaxBufferLength: isLive ? 16 : 32,
                    backBufferLength: 10,
                    xhrSetup: (xhr) => {
                        xhr.withCredentials = true;
                        if (miniNonce) {
                            try { xhr.setRequestHeader('X-SC-Nonce', miniNonce); } catch (e) {}
                        }
                    }
                });
                hls = inst;
                inst.attachMedia(video);
                inst.on(HlsCtor.Events.MEDIA_ATTACHED, () => {
                    if (hls !== inst || closed) return;
                    inst.loadSource(url);
                });
                inst.on(HlsCtor.Events.MANIFEST_PARSED, () => {
                    if (hls !== inst || closed) return;
                    startPlayAttempt();
                });
                inst.on(HlsCtor.Events.ERROR, async (_ev, data) => {
                    if (hls !== inst || closed || !data || !data.fatal) return;
                    const code = data.response && data.response.code;
                    if (!isLive && !tokenRefreshed && (code === 401 || code === 403) && state.videoId) {
                        tokenRefreshed = true;
                        try {
                            const token = localStorage.getItem('token');
                            const headers = { 'Content-Type': 'application/json' };
                            if (token) headers['Authorization'] = `Bearer ${token}`;
                            const r = await fetch(`/video/api/videos/${encodeURIComponent(state.videoId)}/stream-ticket`, {
                                method: 'POST',
                                credentials: 'same-origin',
                                headers,
                                body: '{}'
                            });
                            if (r.ok) {
                                const v = await r.json();
                                if (v && v.stream_token) {
                                    miniNonce = v.stream_nonce || '';
                                    state.streamNonce = miniNonce;
                                    const freshUrl = buildMiniStreamUrl(v.stream_token);
                                    if (state.isMusicMode) {
                                        state.audioUrl = freshUrl;
                                        persistState({ audioUrl: freshUrl });
                                    } else {
                                        state.hlsUrl = freshUrl;
                                        persistState({ hlsUrl: freshUrl });
                                    }
                                    attachStreamUrl(freshUrl, video.currentTime || resumeTime);
                                    return;
                                }
                            }
                        } catch (e) {}
                    }
                    if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR && mediaRecoverCount < 2) {
                        mediaRecoverCount++;
                        try { inst.recoverMediaError(); return; } catch (e) {}
                    }
                    if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR) {
                        try { inst.startLoad(); } catch (e) {}
                    }
                });
            } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
                video.src = url;
                video.addEventListener('loadedmetadata', () => {
                    if (!isLive && resumeTime > 0 && isFinite(video.duration)) {
                        try { video.currentTime = Math.min(resumeTime, Math.max(0, video.duration - 0.5)); } catch (e) {}
                    }
                    startPlayAttempt();
                }, { once: true });
            }
        };

        updatePlayMuteUI();
        updateProgressUI();
        attachStreamUrl(state.isMusicMode ? state.audioUrl : state.hlsUrl, state.currentTime || 0);
    }

    // ==========================================
    // シームレスミニプレイヤーシェル (親 watch.html) との iframe ブリッジ
    // ==========================================
    function getParentWatchShell() {
        try {
            if (window.parent && window.parent !== window && window.parent.__scWatchShell) {
                return window.parent.__scWatchShell;
            }
        } catch (e) {}
        return null;
    }

    function initShellFrameBridge() {
        const shell = getParentWatchShell();
        if (!shell) return false;
        const path = window.location.pathname || '';
        if (/\/(?:login|register|remote|tv-activate|shorts)\.html(?:$|\?)/.test(path)) {
            shell.breakOut(window.location.href);
            return true;
        }
        if (/\/watch\.html(?:$|\?)/.test(path)) {
            shell.openWatchUrl(window.location.href);
            return true;
        }

        const notifyParent = () => {
            try {
                const hasBottomNav = Boolean(document.querySelector('nav.fixed.bottom-0'));
                const relUrl = window.location.pathname + window.location.search + window.location.hash;
                shell.onFrameLoaded(relUrl, document.title, hasBottomNav);
            } catch (e) {}
        };
        notifyParent();
        window.addEventListener('load', notifyParent);
        window.addEventListener('hashchange', notifyParent);

        // 動的タイトル変更（検索結果・チャンネル名等）も親タブタイトルへ即時同期
        const titleEl = document.querySelector('title');
        if (titleEl && typeof MutationObserver !== 'undefined') {
            new MutationObserver(notifyParent).observe(titleEl, { childList: true, characterData: true, subtree: true });
        }

        // モバイルではミニバー分の下部余白を確保し最下部カードまで快適にスクロール可能に
        if (!document.getElementById('sc-shell-child-css')) {
            const st = document.createElement('style');
            st.id = 'sc-shell-child-css';
            st.textContent = '@media (max-width: 767px) { body { padding-bottom: 140px !important; } }';
            document.head.appendChild(st);
        }

        // 同一オリジン内のリンク遷移を親シェル経由に統一し、戻る/進む履歴の二重化と再生停止を防止
        document.addEventListener('click', (e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
            if (!a) return;
            const href = a.getAttribute('href') || '';
            if (!href || href.startsWith('#') || href.startsWith('javascript:') || a.target === '_blank' || a.hasAttribute('download')) return;
            try {
                const dest = new URL(a.href, window.location.href);
                if (dest.origin !== window.location.origin || !dest.pathname.startsWith('/video/')) return;
                if (/\/(?:api|stream|uploads)\//.test(dest.pathname)) return;
                e.preventDefault();
                e.stopPropagation();
                if (/\/watch\.html(?:$|\?)/.test(dest.pathname)) {
                    shell.openWatchUrl(dest.href);
                } else if (/\/(?:login|register|remote|tv-activate|shorts)\.html(?:$|\?)/.test(dest.pathname)) {
                    shell.breakOut(dest.href);
                } else {
                    shell.navigateFrame(dest.href);
                }
            } catch (err) {}
        }, true);

        return true;
    }

    // ==========================================
    // グローバル通知ベル & ブラウザプッシュ通知
    // ==========================================
    let scLastSeenNotifId = Number(localStorage.getItem('sc_last_notif_id') || 0);

    async function fetchAndRenderNotifications(allowBrowserAlert = false) {
        const token = localStorage.getItem('token');
        const badge = document.getElementById('notif-unread-badge');
        const listEl = document.getElementById('notif-list');
        if (!badge && !listEl) return;
        if (!token) {
            if (badge) badge.classList.add('hidden');
            if (listEl) listEl.innerHTML = '<div class="text-center text-gray-500 py-6">ログインすると新着通知が届きます</div>';
            return;
        }
        try {
            const res = await fetch('/video/api/notifications', {
                headers: { 'Authorization': `Bearer ${token}` },
                credentials: 'same-origin'
            });
            if (!res.ok) return;
            const d = await res.json();
            const items = Array.isArray(d.notifications) ? d.notifications : [];
            const unread = Number(d.unreadCount || 0);
            if (badge) {
                badge.textContent = unread > 99 ? '99+' : String(unread);
                badge.classList.toggle('hidden', unread <= 0);
            }
            if (items.length > 0) {
                const newest = items[0];
                if (allowBrowserAlert && !newest.is_read && Number(newest.id) > scLastSeenNotifId) {
                    showNativeBrowserNotification(newest.title || 'StreamCast 通知', newest.body || '', newest.url || '/video/');
                }
                if (Number(newest.id) > scLastSeenNotifId) {
                    scLastSeenNotifId = Number(newest.id);
                    try { localStorage.setItem('sc_last_notif_id', String(scLastSeenNotifId)); } catch (e) {}
                }
            }
            if (listEl) {
                if (items.length === 0) {
                    listEl.innerHTML = '<div class="text-center text-gray-500 py-6">通知はありません</div>';
                } else {
                    listEl.innerHTML = items.map(n => `
                        <a href="${scEscapeHtml(n.url || '/video/')}" onclick="markNotifRead(${Number(n.id)})" class="flex items-start gap-2.5 px-3.5 py-2.5 hover:bg-white/10 transition-colors ${n.is_read ? 'opacity-70' : 'bg-[#00a8e1]/10'}">
                            <span class="w-2 h-2 rounded-full mt-1.5 shrink-0 ${n.is_read ? 'bg-transparent' : 'bg-[#00a8e1]'}"></span>
                            <div class="min-w-0 flex-1 space-y-0.5">
                                <div class="font-bold text-white leading-snug">${scEscapeHtml(n.title || '')}</div>
                                ${n.body ? `<div class="text-[11px] text-gray-300 line-clamp-2">${scEscapeHtml(n.body)}</div>` : ''}
                                <div class="text-[10px] text-gray-500 font-mono">${scEscapeHtml(String(n.created_at || '').replace('T', ' ').slice(0, 16))}</div>
                            </div>
                        </a>
                    `).join('');
                }
            }
        } catch (e) {}
    }

    window.toggleNotifDropdown = function () {
        const dd = document.getElementById('notif-dropdown');
        if (!dd) return;
        const willOpen = dd.classList.contains('hidden');
        dd.classList.toggle('hidden', !willOpen);
        if (willOpen) fetchAndRenderNotifications(false);
    };

    window.markNotifRead = function (id) {
        const token = localStorage.getItem('token');
        if (!token) return;
        fetch('/video/api/notifications/read', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            credentials: 'same-origin',
            body: JSON.stringify({ id }),
            keepalive: true
        }).catch(() => {});
    };

    window.markAllNotifsRead = async function () {
        const token = localStorage.getItem('token');
        if (!token) return;
        await fetch('/video/api/notifications/read', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            credentials: 'same-origin',
            body: JSON.stringify({})
        }).catch(() => {});
        fetchAndRenderNotifications(false);
    };

    function showNativeBrowserNotification(title, body, url) {
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
        const opts = { body: body || '', icon: '/video/default_thumb.jpg', data: { url: url || '/video/' } };
        if (navigator.serviceWorker && navigator.serviceWorker.ready) {
            navigator.serviceWorker.ready.then((reg) => {
                if (reg && typeof reg.showNotification === 'function') {
                    return reg.showNotification(title || 'StreamCast 通知', opts);
                }
                const n = new Notification(title || 'StreamCast 通知', opts);
                n.onclick = () => { if (url) window.location.href = url; };
            }).catch(() => {
                try {
                    const n = new Notification(title || 'StreamCast 通知', opts);
                    n.onclick = () => { if (url) window.location.href = url; };
                } catch (e) {}
            });
            return;
        }
        try {
            const n = new Notification(title || 'StreamCast 通知', opts);
            n.onclick = () => { if (url) window.location.href = url; };
        } catch (e) {}
    }

    function syncPushNotifButtonLabel() {
        const btns = document.querySelectorAll('button[onclick*="enableBrowserPushNotif"]');
        btns.forEach(b => {
            if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                b.textContent = '通知ON';
                b.className = 'text-emerald-400 font-semibold';
            }
        });
    }

    window.enableBrowserPushNotif = function () {
        if (!window.isSecureContext) {
            if (typeof uiToast === 'function') uiToast('HTTPS接続で開くと通知を有効にできます', 'info', 3500);
            return;
        }
        if (typeof Notification === 'undefined') {
            if (typeof uiToast === 'function') uiToast('このブラウザは通知に対応していません（ホーム画面に追加してPWAで開くと対応する場合があります）', 'info', 4000);
            return;
        }
        if (Notification.permission === 'granted') {
            syncPushNotifButtonLabel();
            showNativeBrowserNotification('StreamCast', '通知はすでに有効です', '/video/');
            if (typeof uiToast === 'function') uiToast('通知はすでに許可されています', 'success', 2500);
            return;
        }
        if (Notification.permission === 'denied') {
            if (typeof uiToast === 'function') uiToast('通知がブロックされています。ブラウザのサイト設定（アドレスバー左のアイコン → 権限 → 通知）から許可してください', 'info', 5000);
            return;
        }
        const handleResult = (perm) => {
            syncPushNotifButtonLabel();
            if (perm === 'granted') {
                showNativeBrowserNotification('StreamCast', '新着動画やライブ開始をお知らせします', '/video/');
                if (typeof uiToast === 'function') uiToast('通知を有効にしました', 'success', 3000);
            } else if (perm === 'denied') {
                if (typeof uiToast === 'function') uiToast('通知が拒否されました。ブラウザのサイト設定から許可できます', 'info', 4000);
            } else {
                if (typeof uiToast === 'function') uiToast('通知の許可がキャンセルされました', 'info', 3000);
            }
        };
        try {
            const ret = Notification.requestPermission(handleResult);
            if (ret && typeof ret.then === 'function') {
                ret.then(handleResult).catch(() => {});
            }
        } catch (e) {
            if (typeof uiToast === 'function') uiToast('通知の許可要求に失敗しました', 'info', 3000);
        }
    };

    document.addEventListener('click', (e) => {
        const wrap = document.getElementById('notif-bell-wrap');
        const dd = document.getElementById('notif-dropdown');
        if (wrap && dd && !dd.classList.contains('hidden') && !wrap.contains(e.target)) {
            dd.classList.add('hidden');
        }
    });

    const scOnDomReady = () => {
        injectGlobalResponsiveStyles();
        initWebLaunchSplash();
        initTvDpadNavigation();
        initGlobalWebTvReceiver();
        initGlobalUserAvatarUI();
        if (document.getElementById('notif-bell-wrap')) {
            syncPushNotifButtonLabel();
            fetchAndRenderNotifications(false);
            setInterval(() => { if (!document.hidden) fetchAndRenderNotifications(true); }, 60000);
        }
        const inParentShell = initShellFrameBridge();
        if (!inParentShell) {
            initGlobalWatchPartyKeeper();
            initGlobalMiniPlayer();
        }
    };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', scOnDomReady);
    } else {
        scOnDomReady();
    }

    window.scRenderProgressOverlay = function (v) {
        if (!v) return '';
        const dur = Number(v.duration || 0);
        const pos = Number(v.progress_sec || v.position || 0);
        const ratio = Number(v.progress_ratio || (dur > 0 && pos > 0 ? Math.min(1, pos / dur) : 0));
        const isWatched = Boolean(v.is_watched || (dur > 0 && pos >= Math.max(dur - 20, dur * 0.9)));
        let html = '';
        if (isWatched) {
            html += '<span class="sc-watched-pill"><i class="fas fa-check text-[9px]"></i>視聴済み</span>';
        }
        if (ratio > 0.02) {
            const pct = Math.min(100, Math.max(2, Math.round(ratio * 100)));
            html += `<div class="sc-prog-track"><div class="sc-prog-fill" style="width:${pct}%"></div></div>`;
        }
        return html;
    };

    // 概要欄・コメント向け安全URLリンク化 (長すぎるURLは表示省略・http/https限定でXSS完全防御)
    function scLinkifyText(rawText, opts = {}) {
        const text = String(rawText || '');
        if (!text) return '';
        const maxUrlLen = Math.max(18, Number(opts.maxUrlLen) || 34);
        const onPlainChunk = typeof opts.transformPlain === 'function' ? opts.transformPlain : null;
        const urlRe = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;
        const trimTrailRe = /[.,;:!?)\]]+$/;

        const renderPlain = (seg) => {
            const escaped = escapeHtml(seg);
            return onPlainChunk ? onPlainChunk(escaped) : escaped;
        };

        let out = '';
        let lastIdx = 0;
        let m;
        while ((m = urlRe.exec(text)) !== null) {
            if (m.index > lastIdx) {
                out += renderPlain(text.slice(lastIdx, m.index));
            }
            let rawUrl = m[0];
            let trailing = '';
            while (rawUrl.length > 0) {
                const tm = rawUrl.match(trimTrailRe);
                if (!tm) break;
                const cut = tm[0];
                // Wikipedia等の括弧含むURLのバランスを考慮
                if (cut === ')' && (rawUrl.match(/\(/g) || []).length >= (rawUrl.match(/\)/g) || []).length) break;
                trailing = cut + trailing;
                rawUrl = rawUrl.slice(0, -cut.length);
            }

            let validHref = '';
            let isExternal = false;
            try {
                const parsed = new URL(rawUrl);
                if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                    validHref = parsed.href;
                    isExternal = parsed.origin !== window.location.origin;
                }
            } catch (e) {}

            if (validHref) {
                const compactUrl = rawUrl.replace(/^https?:\/\/(?:www\.)?/i, '');
                const display = compactUrl.length > maxUrlLen
                    ? compactUrl.slice(0, maxUrlLen - 1) + '…'
                    : compactUrl;
                const finalHref = isExternal
                    ? `/video/redirect.html?url=${encodeURIComponent(validHref)}`
                    : validHref;
                out += `<a href="${escapeHtml(finalHref)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()" title="${escapeHtml(validHref)}" class="text-[#38bdf8] hover:text-[#7dd3fc] hover:underline break-all">${escapeHtml(display)}</a>`;
                if (trailing) out += renderPlain(trailing);
            } else {
                out += renderPlain(m[0]);
            }
            lastIdx = urlRe.lastIndex;
        }
        if (lastIdx < text.length) {
            out += renderPlain(text.slice(lastIdx));
        }
        return out;
    }

    // ─── Windows / Android 向け StreamCast アプリ自動起動ハンドオフ (streamcast://) ───
    function buildStreamCastAppDeepLink() {
        const path = window.location.pathname || '';
        const params = new URLSearchParams(window.location.search);
        if (path.endsWith('/watch.html')) {
            const vid = (params.get('id') || '').trim();
            if (!vid) return '';
            const party = (params.get('party') || '').trim();
            const q = new URLSearchParams({ id: vid });
            if (party) q.set('party', party);
            return `streamcast://watch?${q.toString()}`;
        }
        if (path.endsWith('/channel.html')) {
            const cid = (params.get('id') || '').trim();
            return cid ? `streamcast://channel?id=${encodeURIComponent(cid)}` : '';
        }
        if (path.endsWith('/playlist.html')) {
            const pid = (params.get('id') || '').trim();
            return pid ? `streamcast://playlist?id=${encodeURIComponent(pid)}` : '';
        }
        if (path.endsWith('/live.html')) {
            const lid = (params.get('id') || '').trim();
            return lid ? `streamcast://live?id=${encodeURIComponent(lid)}` : 'streamcast://live';
        }
        if (path.endsWith('/shorts.html')) {
            const sid = (params.get('id') || '').trim();
            return sid ? `streamcast://shorts?id=${encodeURIComponent(sid)}` : 'streamcast://shorts';
        }
        if (path.endsWith('/search.html')) {
            const q = (params.get('q') || '').trim();
            return q ? `streamcast://search?q=${encodeURIComponent(q)}` : 'streamcast://search';
        }
        if (path === '/video' || path === '/video/' || path.endsWith('/index.html')) {
            return 'streamcast://home';
        }
        return '';
    }

    const SC_STAY_WEB_KEYS = ['noapp', 'web', 'no_app', 'browser', 'stay'];

    function detectStayWebParam(searchStr) {
        try {
            const params = new URLSearchParams(searchStr !== undefined ? searchStr : window.location.search);
            for (const k of SC_STAY_WEB_KEYS) {
                if (!params.has(k)) continue;
                const raw = String(params.get(k) || '').trim();
                const lower = raw.toLowerCase();
                if (lower !== '0' && lower !== 'false' && lower !== 'off') {
                    return { key: k, value: raw || '1' };
                }
            }
        } catch (e) {}
        return null;
    }

    function hasNoAppQueryParam(searchStr) {
        return Boolean(detectStayWebParam(searchStr));
    }

    function getActiveStayWebParam() {
        const fromUrl = detectStayWebParam(window.location.search);
        if (fromUrl) return fromUrl;
        try {
            const savedKey = sessionStorage.getItem('sc_stay_web_key') || '';
            const savedVal = sessionStorage.getItem('sc_stay_web_val') || '1';
            if (savedKey && SC_STAY_WEB_KEYS.includes(savedKey)) {
                return { key: savedKey, value: savedVal || '1' };
            }
        } catch (e) {}
        return { key: 'web', value: '1' };
    }

    function scIsWebStayMode() {
        try {
            const params = new URLSearchParams(window.location.search);
            if (params.get('app') === '1' || params.get('noapp') === '0' || params.get('web') === '0') {
                sessionStorage.removeItem('sc_stay_web');
                sessionStorage.removeItem('sc_stay_web_key');
                sessionStorage.removeItem('sc_stay_web_val');
                return false;
            }
            const hit = detectStayWebParam(window.location.search);
            if (hit) {
                sessionStorage.setItem('sc_stay_web', '1');
                sessionStorage.setItem('sc_stay_web_key', hit.key);
                sessionStorage.setItem('sc_stay_web_val', hit.value);
                return true;
            }
            return sessionStorage.getItem('sc_stay_web') === '1';
        } catch (e) {
            return hasNoAppQueryParam(window.location.search);
        }
    }

    function appendStayWebParamToUrl(urlStr) {
        if (!urlStr || typeof urlStr !== 'string') return urlStr;
        const trimmed = urlStr.trim();
        if (!trimmed || trimmed.startsWith('#') || /^(?:javascript|mailto|tel|data|blob|streamcast):/i.test(trimmed)) {
            return urlStr;
        }
        try {
            const u = new URL(trimmed, window.location.href);
            if (u.origin !== window.location.origin) return urlStr;
            if (!u.pathname.startsWith('/video')) return urlStr;
            // API・動画ストリーム・静的アップロードへのリンクは除外
            if (/^\/video\/(?:api|stream|uploads|builds)\//i.test(u.pathname)) return urlStr;
            if (u.searchParams.get('app') === '1' || u.searchParams.get('noapp') === '0' || u.searchParams.get('web') === '0') {
                return urlStr;
            }
            if (hasNoAppQueryParam(u.search)) return urlStr;
            const p = getActiveStayWebParam();
            u.searchParams.set(p.key, p.value);
            return u.pathname + u.search + u.hash;
        } catch (e) {
            return urlStr;
        }
    }

    // ?web / ?noapp 指定時、ページ遷移・新規タブ・SPA切替・検索フォーム送信のすべてでクエリを外れないよう自動維持
    (function initStayWebQueryPersistence() {
        try {
            if (!scIsWebStayMode()) return;

            // 1. 現在URLにクエリが抜けていればアドレスバーへ即時復元
            const origReplaceState = history.replaceState.bind(history);
            const origPushState = history.pushState.bind(history);
            if (!hasNoAppQueryParam(window.location.search)) {
                const fixedCur = appendStayWebParamToUrl(window.location.pathname + window.location.search + window.location.hash);
                if (fixedCur && fixedCur !== (window.location.pathname + window.location.search + window.location.hash)) {
                    try { origReplaceState(history.state, '', fixedCur); } catch (e) {}
                }
            }

            // 2. SPA遷移 (pushState / replaceState) でも自動でクエリを維持
            if (!window.__scStayWebHistoryWrapped) {
                window.__scStayWebHistoryWrapped = true;
                history.pushState = function (state, unused, url) {
                    if (typeof url === 'string' && scIsWebStayMode()) {
                        url = appendStayWebParamToUrl(url);
                    }
                    return origPushState(state, unused, url);
                };
                history.replaceState = function (state, unused, url) {
                    if (typeof url === 'string' && scIsWebStayMode()) {
                        url = appendStayWebParamToUrl(url);
                    }
                    return origReplaceState(state, unused, url);
                };
            }

            // 3. window.open() による新規タブでも維持
            if (typeof window.open === 'function' && !window.__scStayWebOpenWrapped) {
                window.__scStayWebOpenWrapped = true;
                const origOpen = window.open.bind(window);
                window.open = function (url, target, features) {
                    if (typeof url === 'string' && scIsWebStayMode()) {
                        url = appendStayWebParamToUrl(url);
                    }
                    return origOpen(url, target, features);
                };
            }

            // 4. 全 <a href="/video/..."> にクエリを自動付与（右クリック・新規タブ・Android App Links 対策）
            const patchAnchor = (a) => {
                if (!a || a.tagName !== 'A') return;
                const rawHref = a.getAttribute('href');
                if (!rawHref) return;
                const next = appendStayWebParamToUrl(rawHref);
                if (next && next !== rawHref) {
                    a.setAttribute('href', next);
                }
            };
            const patchTree = (root) => {
                if (!root) return;
                if (root.tagName === 'A') patchAnchor(root);
                else if (root.querySelectorAll) {
                    root.querySelectorAll('a[href]').forEach(patchAnchor);
                }
            };

            const bindDomObservers = () => {
                patchTree(document);
                if (typeof MutationObserver === 'function' && document.body) {
                    const mo = new MutationObserver((muts) => {
                        if (!scIsWebStayMode()) return;
                        for (const m of muts) {
                            if (m.type === 'attributes' && m.attributeName === 'href') {
                                patchAnchor(m.target);
                            } else if (m.addedNodes && m.addedNodes.length) {
                                m.addedNodes.forEach(patchTree);
                            }
                        }
                    });
                    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
                }
            };
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', bindDomObservers, { once: true });
            } else {
                bindDomObservers();
            }

            // クリック直前にも念のため最新hrefを補正
            const onLinkInteract = (e) => {
                if (!scIsWebStayMode()) return;
                const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
                if (a) patchAnchor(a);
            };
            document.addEventListener('click', onLinkInteract, true);
            document.addEventListener('auxclick', onLinkInteract, true);

            // 5. GET フォーム送信時にも hidden input を自動挿入
            document.addEventListener('submit', (e) => {
                if (!scIsWebStayMode()) return;
                const form = e.target;
                if (!form || form.tagName !== 'FORM') return;
                const method = String(form.getAttribute('method') || 'get').toLowerCase();
                if (method !== 'get') return;
                const p = getActiveStayWebParam();
                if (!form.querySelector(`input[name="${p.key}"]`)) {
                    const hid = document.createElement('input');
                    hid.type = 'hidden';
                    hid.name = p.key;
                    hid.value = p.value;
                    form.appendChild(hid);
                }
            }, true);
        } catch (e) {}
    })();

    (function initNativeAppAutoLaunch() {
        try {
            if (window.self !== window.top) return; // iframe / SPAフレーム内は除外
            const ua = navigator.userAgent || '';
            // すでにアプリ内 WebView / Electron の場合は除外
            if (/StreamCastAndroid|StreamCastDesktop|Electron/i.test(ua)) return;
            const isWin = /Windows/i.test(ua);
            const isAndroid = /Android/i.test(ua);
            if (!isWin && !isAndroid) return;

            // ?noapp=1 / ?noapp / ?web=1 / ?web / ?browser=1 / ?stay=1 が付いていれば一切アプリへ飛ばさない
            if (scIsWebStayMode()) return;

            const deepLink = buildStreamCastAppDeepLink();
            if (!deepLink) return;

            const autoDisabled = localStorage.getItem('sc_auto_open_app') === '0';

            const showFallbackBar = () => {
                if (document.hidden || document.getElementById('sc-app-handoff-bar')) return;
                const bar = document.createElement('div');
                bar.id = 'sc-app-handoff-bar';
                bar.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:99990;display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:12px;background:rgba(13,22,39,0.96);border:1px solid rgba(0,168,225,0.45);box-shadow:0 10px 28px rgba(0,0,0,0.5);font-family:inherit;font-size:12px;color:#e2e8f0;max-width:calc(100vw - 28px);';
                bar.innerHTML = `
                    <a href="${escapeHtml(deepLink)}" style="padding:5px 10px;border-radius:8px;background:#00a8e1;color:#050a14;font-weight:700;text-decoration:none;white-space:nowrap;">アプリで開く</a>
                    <button type="button" id="sc-app-handoff-off" style="background:none;border:0;color:#94a3b8;font-size:11px;cursor:pointer;white-space:nowrap;">${autoDisabled ? '自動起動ON' : '自動起動OFF'}</button>
                    <button type="button" id="sc-app-handoff-close" style="background:none;border:0;color:#64748b;font-size:14px;cursor:pointer;line-height:1;padding:0 2px;">×</button>
                `;
                document.body.appendChild(bar);
                const offBtn = document.getElementById('sc-app-handoff-off');
                if (offBtn) {
                    offBtn.onclick = () => {
                        if (autoDisabled) {
                            localStorage.removeItem('sc_auto_open_app');
                            window.location.href = deepLink;
                        } else {
                            localStorage.setItem('sc_auto_open_app', '0');
                            bar.remove();
                        }
                    };
                }
                const closeBtn = document.getElementById('sc-app-handoff-close');
                if (closeBtn) closeBtn.onclick = () => bar.remove();
            };

            if (!autoDisabled) {
                // 同一ページでの無限発火を避けつつ初回アクセス時に自動で streamcast:// を起動
                const navKey = 'sc_launched_' + window.location.pathname + window.location.search;
                const lastAt = Number(sessionStorage.getItem(navKey) || 0);
                if (Date.now() - lastAt > 4000) {
                    sessionStorage.setItem(navKey, String(Date.now()));
                    setTimeout(() => {
                        if (document.hidden) return;
                        try { window.location.href = deepLink; } catch (e) {}
                        // アプリ未インストールや初回確認が出た場合のみ控えめに手動ボタンを表示
                        setTimeout(() => {
                            if (!document.hidden && document.body) showFallbackBar();
                        }, 1400);
                    }, 120);
                }
            }
        } catch (e) {}
    })();

    // ─── 有効なプラグインのみフロントエンドで安全に起動 (OFF時はゼロ通信・ゼロ負荷) ───
    (async function initEnabledClientPlugins() {
        try {
            if (window.self !== window.top) return;
            const r = await fetch('/video/api/plugins/public-config', { cache: 'no-store', credentials: 'same-origin' });
            if (!r.ok) return;
            const cfg = await r.json();
            window.__scPluginConfig = cfg;
            window.dispatchEvent(new CustomEvent('sc:plugins-ready', { detail: cfg }));

            // 1. Web パフォーマンス監視 (Core Web Vitals: LCP / TTFB / CLS / Heap)
            if (cfg && cfg.perfMonitor && cfg.perfMonitor.enabled) {
                const rate = Number(cfg.perfMonitor.sampleRate || 100);
                if (Math.random() * 100 <= rate) {
                    const metrics = { page: window.location.pathname || '/', lcp: null, ttfb: null, cls: 0, inp: null, heapMb: null };
                    try {
                        const nav = performance.getEntriesByType('navigation')[0];
                        if (nav && Number.isFinite(nav.responseStart) && nav.responseStart > 0) {
                            metrics.ttfb = Math.round(nav.responseStart);
                        }
                    } catch (e) {}
                    try {
                        new PerformanceObserver((list) => {
                            const entries = list.getEntries();
                            const last = entries[entries.length - 1];
                            if (last) metrics.lcp = Math.round(last.startTime);
                        }).observe({ type: 'largest-contentful-paint', buffered: true });
                    } catch (e) {}
                    try {
                        new PerformanceObserver((list) => {
                            for (const e of list.getEntries()) {
                                if (!e.hadRecentInput) metrics.cls = Math.round((metrics.cls + e.value) * 1000) / 1000;
                            }
                        }).observe({ type: 'layout-shift', buffered: true });
                    } catch (e) {}
                    let sent = false;
                    const flush = () => {
                        if (sent) return;
                        sent = true;
                        try {
                            if (metrics.lcp === null && performance && performance.now) {
                                metrics.lcp = Math.round(performance.now());
                            }
                            if (performance && performance.memory && performance.memory.usedJSHeapSize) {
                                metrics.heapMb = Math.round((performance.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10;
                            }
                            const bodyStr = JSON.stringify(metrics);
                            if (navigator.sendBeacon) {
                                const blob = new Blob([bodyStr], { type: 'application/json' });
                                navigator.sendBeacon('/video/api/plugins/perf/beacon', blob);
                            } else {
                                fetch('/video/api/plugins/perf/beacon', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    credentials: 'same-origin',
                                    keepalive: true,
                                    body: bodyStr
                                }).catch(() => {});
                            }
                        } catch (e) {}
                    };
                    // ページ読込完了から2.5秒後に初回計測を自動送信（タブを閉じなくても即座に管理画面へ反映）
                    const scheduleInitial = () => setTimeout(flush, 2500);
                    if (document.readyState === 'complete') scheduleInitial();
                    else window.addEventListener('load', scheduleInitial, { once: true });
                    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
                    window.addEventListener('pagehide', flush);
                }
            }

            // 2. Web アナリティクス & エラー収集は独自ファーストパーティ基盤を使用
            // (外部 google-analytics.com/g/collect はブラウザのトラッキング防止で ERR_BLOCKED_BY_CLIENT になるためロードしない)
        } catch (e) {}
    })();

    function scGetDeviceId() {
        try {
            let id = localStorage.getItem('sc_browser_device_id');
            if (!id) {
                id = 'web_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
                localStorage.setItem('sc_browser_device_id', id);
            }
            return id;
        } catch (e) {
            return 'web_anon';
        }
    }

    function scGetTabSessionId() {
        try {
            let sid = sessionStorage.getItem('sc_tab_session_id');
            if (!sid) {
                sid = 'tab_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
                sessionStorage.setItem('sc_tab_session_id', sid);
            }
            return sid;
        } catch (e) {
            return 'tab_' + Date.now().toString(36);
        }
    }

    // ==========================================
    // フレンド・オンライン端末プレゼンス・Watch Party 即時開始/承認システム
    // ==========================================
    const scPresenceState = {
        ws: null,
        connected: false,
        user: null,
        reconnectTimer: null,
        hbTimer: null,
        currentInviteId: ''
    };

    function scDetectWebDeviceName() {
        const ua = navigator.userAgent || '';
        const isIpad = /iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        const isMobile = /iPhone|Android/i.test(ua);
        const br = /Edg\//i.test(ua) ? 'Edge' : (/Chrome\//i.test(ua) ? 'Chrome' : (/Safari\//i.test(ua) ? 'Safari' : (/Firefox\//i.test(ua) ? 'Firefox' : 'Web')));
        if (isIpad) return `iPad (${br})`;
        if (isMobile) return `スマホ (${br})`;
        return `PCブラウザ (${br})`;
    }

    function scShowFloatingToast(msg, color = '#0ea5e9') {
        try {
            let box = document.getElementById('sc-global-presence-toast');
            if (!box) {
                box = document.createElement('div');
                box.id = 'sc-global-presence-toast';
                box.style.cssText = 'position:fixed;bottom:22px;left:50%;transform:translateX(-50%);z-index:2147483640;padding:10px 18px;border-radius:999px;background:rgba(10,16,30,0.95);color:#f8fafc;font-size:13px;font-weight:700;border:1px solid rgba(56,189,248,0.4);box-shadow:0 12px 32px rgba(0,0,0,0.55);backdrop-filter:blur(12px);max-width:92vw;text-align:center;transition:opacity .25s;';
                document.body.appendChild(box);
            }
            box.style.borderColor = color;
            box.textContent = String(msg || '');
            box.style.opacity = '1';
            box.style.display = 'block';
            clearTimeout(box._t);
            box._t = setTimeout(() => { box.style.opacity = '0'; setTimeout(() => { box.style.display = 'none'; }, 260); }, 3800);
        } catch {}
    }

    function scCloseInviteBanner(inviteId) {
        const el = document.getElementById('sc-wp-invite-banner');
        if (!el) return;
        if (!inviteId || el.dataset.inviteId === inviteId) {
            el.remove();
            if (scPresenceState.currentInviteId === inviteId) scPresenceState.currentInviteId = '';
        }
    }

    function scShowWpInviteBanner(invite) {
        if (!invite || !invite.inviteId) return;
        if (scPresenceState.currentInviteId === invite.inviteId) return;
        scPresenceState.currentInviteId = invite.inviteId;
        scCloseInviteBanner();
        const wrap = document.createElement('div');
        wrap.id = 'sc-wp-invite-banner';
        wrap.dataset.inviteId = invite.inviteId;
        wrap.style.cssText = 'position:fixed;right:18px;bottom:20px;z-index:2147483642;width:min(360px,calc(100vw - 28px));background:rgba(13,21,38,0.96);border:1px solid rgba(14,165,233,0.55);border-radius:16px;padding:15px 16px;box-shadow:0 18px 48px rgba(0,0,0,0.65);backdrop-filter:blur(16px);color:#f8fafc;font-family:system-ui,-apple-system,sans-serif;';
        wrap.innerHTML = `
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
                <span style="width:9px;height:9px;border-radius:50%;background:#10b981;box-shadow:0 0 10px #10b981;flex-shrink:0;"></span>
                <strong style="font-size:13px;color:#38bdf8;">Watch Party の招待が届きました</strong>
            </div>
            <div style="font-size:13px;line-height:1.5;color:#e2e8f0;margin-bottom:12px;">
                <strong>${escapeHtml(invite.fromName || 'フレンド')}</strong> さんから一緒に視聴する招待です<br>
                <span style="color:#94a3b8;font-size:12px;">動画: ${escapeHtml(invite.videoTitle || '動画')}</span>
            </div>
            <div style="display:flex;gap:8px;justify-content:flex-end;">
                <button type="button" id="sc-wpi-decline" style="padding:7px 14px;border-radius:10px;border:1px solid rgba(255,255,255,0.16);background:rgba(255,255,255,0.08);color:#cbd5e1;font-size:12px;font-weight:700;cursor:pointer;">辞退</button>
                <button type="button" id="sc-wpi-accept" style="padding:7px 16px;border-radius:10px;border:0;background:#0ea5e9;color:#050a14;font-size:12px;font-weight:800;cursor:pointer;">承認して参加</button>
            </div>
        `;
        document.body.appendChild(wrap);
        const respond = async (accept) => {
            scCloseInviteBanner(invite.inviteId);
            try {
                const res = await fetch(`/video/api/watch-party/invites/${encodeURIComponent(invite.inviteId)}/respond`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ accept })
                });
                const d = await res.json().catch(() => ({}));
                if (accept && res.ok && d.roomId && d.videoId) {
                    const stayWeb = scIsWebStayMode() ? '&web=1' : '';
                    window.location.href = `/video/watch.html?id=${encodeURIComponent(d.videoId)}&party=${encodeURIComponent(d.roomId)}${stayWeb}`;
                } else if (!accept) {
                    scShowFloatingToast('ウォッチパーティの招待を辞退しました', '#64748b');
                }
            } catch {}
        };
        wrap.querySelector('#sc-wpi-accept').onclick = () => respond(true);
        wrap.querySelector('#sc-wpi-decline').onclick = () => respond(false);
    }

    function scHandleAutoJoin(aj) {
        if (!aj || !aj.roomId || !aj.videoId) return;
        const curParams = new URLSearchParams(window.location.search);
        if (window.location.pathname.includes('watch.html') && curParams.get('party') === aj.roomId && curParams.get('id') === aj.videoId) {
            return;
        }
        scShowFloatingToast(`${aj.fromDeviceName || '別端末'} からウォッチパーティを開始します...`, '#10b981');
        const stayWeb = scIsWebStayMode() ? '&web=1' : '';
        setTimeout(() => {
            window.location.href = `/video/watch.html?id=${encodeURIComponent(aj.videoId)}&party=${encodeURIComponent(aj.roomId)}${stayWeb}`;
        }, 350);
    }

    function scGetCurrentWebActivity() {
        try {
            if (window.location.pathname.includes('watch.html')) {
                const p = new URLSearchParams(window.location.search);
                const vid = p.get('id') || '';
                const title = (document.getElementById('video-title')?.textContent || document.title || '').replace(/\s*-\s*StreamCast.*$/, '').trim();
                return { type: p.get('party') ? 'watchparty' : 'watching', videoId: vid, videoTitle: title.slice(0, 100) };
            }
        } catch {}
        return { type: 'idle', videoId: '', videoTitle: '' };
    }

    // ─── StreamCast Notification Sound Engine (Web Audio API 合成チャイム) ───
    const SC_SOUND_KEY = 'sc_notify_sound_v1';
    let scSoundCtx = null;
    let scLastChatSoundAt = 0;

    function scIsNotifySoundEnabled() {
        try { return localStorage.getItem(SC_SOUND_KEY) !== '0'; } catch { return true; }
    }
    function scSetNotifySoundEnabled(flag) {
        try { localStorage.setItem(SC_SOUND_KEY, flag ? '1' : '0'); } catch {}
    }
    function scEnsureAudioCtx() {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        if (!scSoundCtx) scSoundCtx = new Ctx();
        if (scSoundCtx.state === 'suspended') {
            scSoundCtx.resume().catch(() => {});
        }
        return scSoundCtx;
    }
    // ブラウザの自動再生ポリシー対策: 初回操作時にAudioContextを事前アンロック
    (function bindSoundUnlock() {
        const unlock = () => {
            try { scEnsureAudioCtx(); } catch {}
            window.removeEventListener('pointerdown', unlock, true);
            window.removeEventListener('keydown', unlock, true);
        };
        window.addEventListener('pointerdown', unlock, { capture: true, passive: true });
        window.addEventListener('keydown', unlock, { capture: true, passive: true });
    })();

    function scPlayNotifySound(kind = 'invite', opts = {}) {
        if (!opts.force && !scIsNotifySoundEnabled()) return false;
        const nowMs = Date.now();
        if (kind === 'chat') {
            if (nowMs - scLastChatSoundAt < 1500) return false;
            scLastChatSoundAt = nowMs;
        }
        const ctx = scEnsureAudioCtx();
        if (!ctx) return false;
        try {
            const t0 = ctx.currentTime + 0.015;
            const playTone = (freq, startOff, dur, vol, type = 'sine') => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = type;
                osc.frequency.setValueAtTime(freq, t0 + startOff);
                gain.gain.setValueAtTime(0.0001, t0 + startOff);
                gain.gain.exponentialRampToValueAtTime(vol, t0 + startOff + 0.018);
                gain.gain.exponentialRampToValueAtTime(0.0001, t0 + startOff + dur);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(t0 + startOff);
                osc.stop(t0 + startOff + dur + 0.02);
            };
            if (kind === 'invite') {
                // Watch Party 招待: 澄んだ上昇アルペジオ (C5 -> E5 -> G5 -> C6)
                playTone(523.25, 0.00, 0.24, 0.16, 'sine');
                playTone(659.25, 0.09, 0.24, 0.15, 'sine');
                playTone(783.99, 0.18, 0.26, 0.14, 'triangle');
                playTone(1046.50, 0.27, 0.42, 0.17, 'sine');
            } else if (kind === 'join') {
                // 自動参加 / 承諾 / フレンド成立 / ホスト昇格 (E5 -> B5)
                playTone(659.25, 0.00, 0.20, 0.13, 'sine');
                playTone(987.77, 0.10, 0.30, 0.14, 'sine');
            } else if (kind === 'friend') {
                // フレンド申請着信 (G5 -> C6)
                playTone(783.99, 0.00, 0.18, 0.13, 'sine');
                playTone(1046.50, 0.11, 0.28, 0.14, 'sine');
            } else if (kind === 'subtle') {
                // 控えめ通知 (辞退など)
                playTone(587.33, 0.00, 0.14, 0.09, 'sine');
                playTone(440.00, 0.09, 0.18, 0.08, 'sine');
            } else {
                // チャット受信 (軽く控えめな単音ポップ)
                playTone(880.00, 0.00, 0.12, 0.08, 'sine');
            }
            return true;
        } catch {
            return false;
        }
    }
    window.StreamCastSound = {
        play: scPlayNotifySound,
        isEnabled: scIsNotifySoundEnabled,
        setEnabled: scSetNotifySoundEnabled
    };

    function scConnectPresenceWs() {
        if (scPresenceState.ws && (scPresenceState.ws.readyState === WebSocket.OPEN || scPresenceState.ws.readyState === WebSocket.CONNECTING)) return;
        const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${wsProto}//${location.host}/video/ws`);
        scPresenceState.ws = ws;
        ws.onopen = () => {
            scPresenceState.connected = true;
            ws.send(JSON.stringify({
                type: 'presence_hello',
                deviceId: scGetDeviceId(),
                deviceName: scDetectWebDeviceName(),
                platform: (/iPad/i.test(navigator.userAgent) ? 'ipad' : 'web'),
                activity: scGetCurrentWebActivity()
            }));
        };
        ws.onmessage = (ev) => {
            try {
                const d = JSON.parse(ev.data);
                if (d.type === 'presence_ack') {
                    if (Array.isArray(d.pendingAutoJoins) && d.pendingAutoJoins.length > 0) {
                        scPlayNotifySound('join');
                        scHandleAutoJoin(d.pendingAutoJoins[d.pendingAutoJoins.length - 1]);
                    } else if (Array.isArray(d.pendingInvites) && d.pendingInvites.length > 0) {
                        scPlayNotifySound('invite');
                        scShowWpInviteBanner(d.pendingInvites[0]);
                    }
                } else if (d.type === 'wp_auto_join') {
                    scPlayNotifySound('join');
                    scHandleAutoJoin(d);
                } else if (d.type === 'wp_invite_received' && d.invite) {
                    scPlayNotifySound('invite');
                    scShowWpInviteBanner(d.invite);
                } else if (d.type === 'wp_invite_resolved') {
                    scCloseInviteBanner(d.inviteId);
                } else if (d.type === 'wp_invite_result') {
                    scPlayNotifySound(d.accepted ? 'join' : 'subtle');
                    scShowFloatingToast(
                        d.accepted ? `${d.responderName || 'フレンド'} さんがウォッチパーティに参加しました！` : `${d.responderName || 'フレンド'} さんが招待を辞退しました`,
                        d.accepted ? '#10b981' : '#f59e0b'
                    );
                } else if (d.type === 'friend_request_received') {
                    scPlayNotifySound('friend');
                    scShowFloatingToast(`${d.fromName || 'ユーザー'} さんからフレンド申請が届きました`, '#0ea5e9');
                    scRefreshFriendsNavBadge();
                } else if (d.type === 'friend_accepted') {
                    scPlayNotifySound('join');
                    scShowFloatingToast(`${d.byName || 'ユーザー'} さんとフレンドになりました！`, '#10b981');
                }
            } catch {}
        };
        ws.onclose = () => {
            scPresenceState.connected = false;
            clearTimeout(scPresenceState.reconnectTimer);
            scPresenceState.reconnectTimer = setTimeout(() => {
                if (scPresenceState.user) scConnectPresenceWs();
            }, 6000);
        };
    }

    async function scRefreshFriendsNavBadge() {
        try {
            const res = await fetch('/video/api/friends');
            if (!res.ok) return;
            const d = await res.json();
            const cnt = Array.isArray(d.incoming) ? d.incoming.length : 0;
            document.querySelectorAll('.sc-friends-badge-dot').forEach((el) => {
                el.textContent = cnt > 0 ? String(cnt) : '';
                el.style.display = cnt > 0 ? 'inline-flex' : 'none';
            });
        } catch {}
    }

    function scInjectFriendsHeaderButton() {
        // フレンド画面・設定/管理画面・ログイン画面には重複するフレンドボタンを自動挿入しない
        if (/(?:friends|manage|settings|admin|login)\.html/i.test(window.location.pathname)) return;
        if (document.getElementById('sc-hdr-friends-btn') || document.getElementById('header-friends-link')) {
            scRefreshFriendsNavBadge();
            return;
        }
        // ヘッダー右側コンテナ（動画タイトル・ロゴより右側）を優先して配置
        const nav = document.querySelector('header nav')
            || document.querySelector('header > div > div:last-child')
            || document.querySelector('header > div:last-child')
            || document.querySelector('header');
        if (!nav) return;
        const link = document.createElement('a');
        link.id = 'sc-hdr-friends-btn';
        link.href = '/video/friends.html';
        link.title = 'フレンド';
        link.style.cssText = 'position:relative;display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:999px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.12);color:#e2e8f0;font-size:12px;font-weight:700;text-decoration:none;white-space:nowrap;flex-shrink:0;';
        link.innerHTML = '<i class="fas fa-user-friends" style="font-size:12px;"></i><span>フレンド</span><span class="sc-friends-badge-dot" style="display:none;min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:#ef4444;color:#fff;font-size:10px;align-items:center;justify-content:center;"></span>';
        nav.appendChild(link);
        scRefreshFriendsNavBadge();
    }

    async function openFriendsModal() {
        let modal = document.getElementById('sc-friends-modal');
        if (modal) modal.remove();
        modal = document.createElement('div');
        modal.id = 'sc-friends-modal';
        modal.style.cssText = 'position:fixed;inset:0;z-index:2147483641;background:rgba(2,6,14,0.78);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:16px;';
        modal.innerHTML = `
            <div style="width:min(520px,100%);max-height:88vh;overflow-y:auto;background:#0d1526;border:1px solid rgba(255,255,255,0.14);border-radius:18px;padding:20px;color:#f8fafc;box-shadow:0 24px 60px rgba(0,0,0,0.7);">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;">
                    <h3 style="margin:0;font-size:16px;font-weight:800;">フレンド</h3>
                    <button type="button" id="sc-fr-close" style="background:rgba(255,255,255,0.08);border:0;color:#cbd5e1;width:32px;height:32px;border-radius:999px;cursor:pointer;font-size:14px;"><i class="fas fa-times"></i></button>
                </div>
                <div id="sc-fr-body" style="font-size:13px;color:#cbd5e1;">読み込み中...</div>
            </div>
        `;
        document.body.appendChild(modal);
        modal.querySelector('#sc-fr-close').onclick = () => modal.remove();
        modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

        const render = async () => {
            const body = modal.querySelector('#sc-fr-body');
            const res = await fetch('/video/api/friends');
            if (!res.ok) {
                body.innerHTML = '<div style="padding:20px;text-align:center;color:#f87171;">ログインが必要です</div>';
                return;
            }
            const d = await res.json();
            const s = d.settings || {};
            body.innerHTML = `
                <div style="background:rgba(0,0,0,0.32);border:1px solid rgba(255,255,255,0.1);border-radius:12px;padding:12px;margin-bottom:14px;">
                    <div style="font-size:11px;color:#94a3b8;margin-bottom:4px;">フレンドコード</div>
                    <div style="display:flex;align-items:center;gap:8px;">
                        <code style="font-size:15px;font-weight:800;color:#38bdf8;letter-spacing:0.06em;">${escapeHtml(d.myFriendCode || '')}</code>
                        <button type="button" id="sc-fr-copy-code" style="padding:4px 10px;border-radius:8px;border:0;background:rgba(14,165,233,0.2);color:#38bdf8;font-size:11.5px;font-weight:700;cursor:pointer;">コピー</button>
                    </div>
                </div>

                <div style="display:flex;gap:8px;margin-bottom:12px;">
                    <input id="sc-fr-add-input" type="text" placeholder="ユーザー名またはフレンドコード" style="flex:1;padding:9px 12px;border-radius:10px;border:1px solid rgba(255,255,255,0.16);background:#070d1a;color:#fff;font-size:13px;">
                    <button type="button" id="sc-fr-add-btn" style="padding:0 16px;border-radius:10px;border:0;background:#0ea5e9;color:#050a14;font-weight:800;font-size:12.5px;cursor:pointer;">申請</button>
                </div>
                <div id="sc-fr-add-msg" style="font-size:12px;color:#38bdf8;margin-bottom:10px;"></div>

                ${(d.incoming && d.incoming.length) ? `
                    <div style="margin-bottom:14px;">
                        <div style="font-size:12px;font-weight:800;color:#fbbf24;margin-bottom:6px;">申請中 ${d.incoming.length}</div>
                        ${d.incoming.map(r => `
                            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:10px;background:rgba(251,191,36,0.08);border:1px solid rgba(251,191,36,0.25);margin-bottom:6px;">
                                <div><strong>${escapeHtml(r.displayName)}</strong> <span style="font-size:11px;color:#94a3b8;">@${escapeHtml(r.username)}</span></div>
                                <div style="display:flex;gap:6px;">
                                    <button type="button" class="sc-fr-acc" data-fid="${r.friendshipId}" style="padding:5px 11px;border-radius:8px;border:0;background:#10b981;color:#050a14;font-weight:800;font-size:11.5px;cursor:pointer;">承認</button>
                                    <button type="button" class="sc-fr-dec" data-fid="${r.friendshipId}" style="padding:5px 10px;border-radius:8px;border:0;background:rgba(255,255,255,0.1);color:#cbd5e1;font-size:11.5px;cursor:pointer;">辞退</button>
                                </div>
                            </div>
                        `).join('')}
                    </div>
                ` : ''}

                <div style="margin-bottom:14px;">
                    <div style="font-size:12px;font-weight:800;color:#e2e8f0;margin-bottom:6px;">フレンド ${(d.friends || []).length}</div>
                    ${(d.friends && d.friends.length) ? d.friends.map(f => `
                        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:10px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);margin-bottom:6px;">
                            <div style="min-width:0;">
                                <div style="display:flex;align-items:center;gap:6px;">
                                    <span style="width:8px;height:8px;border-radius:50%;background:${f.online ? '#10b981' : '#475569'};flex-shrink:0;"></span>
                                    <strong>${escapeHtml(f.displayName)}</strong>
                                    <span style="font-size:11px;color:#94a3b8;">@${escapeHtml(f.username)}</span>
                                </div>
                                <div style="font-size:11px;color:#94a3b8;margin-top:2px;">
                                    ${f.online ? (f.activity && f.activity.videoTitle ? '視聴中: ' + escapeHtml(f.activity.videoTitle) : 'オンライン') : 'オフライン'}
                                    ${!f.allowFriendWatchParty ? ' · 同時視聴オフ' : ''}
                                </div>
                            </div>
                            <button type="button" class="sc-fr-del" data-uid="${f.userId}" style="padding:4px 10px;border-radius:8px;border:1px solid rgba(239,68,68,0.35);background:transparent;color:#f87171;font-size:11px;cursor:pointer;">解除</button>
                        </div>
                    `).join('') : '<div style="font-size:12px;color:#64748b;padding:8px 0;">フレンドはいません</div>'}
                </div>

                <div style="background:rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.1);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:9px;">
                    <div style="font-size:12px;font-weight:800;color:#e2e8f0;">設定</div>
                    <label style="display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:pointer;">
                        <span>フレンドとの同時視聴</span>
                        <input type="checkbox" id="sc-fr-set-wp" ${s.allow_friend_watch_party !== false ? 'checked' : ''}>
                    </label>
                    <label style="display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:pointer;">
                        <span>オンライン状態を表示</span>
                        <input type="checkbox" id="sc-fr-set-online" ${s.show_online_status !== false ? 'checked' : ''}>
                    </label>
                    <label style="display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:pointer;">
                        <span>フレンド申請を受け付ける</span>
                        <input type="checkbox" id="sc-fr-set-req" ${s.allow_friend_requests !== false ? 'checked' : ''}>
                    </label>
                </div>
            `;

            body.querySelector('#sc-fr-copy-code').onclick = () => {
                navigator.clipboard?.writeText(d.myFriendCode || '');
                scShowFloatingToast('コピーしました');
            };
            body.querySelector('#sc-fr-add-btn').onclick = async () => {
                const q = (body.querySelector('#sc-fr-add-input').value || '').trim();
                if (!q) return;
                const r2 = await fetch('/video/api/friends/request', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ query: q })
                });
                const j2 = await r2.json().catch(() => ({}));
                body.querySelector('#sc-fr-add-msg').textContent = j2.message || j2.error || '';
                if (r2.ok) { body.querySelector('#sc-fr-add-input').value = ''; render(); }
            };
            body.querySelectorAll('.sc-fr-acc').forEach(b => b.onclick = async () => {
                await fetch(`/video/api/friends/${b.dataset.fid}/accept`, { method: 'POST' });
                scRefreshFriendsNavBadge(); render();
            });
            body.querySelectorAll('.sc-fr-dec').forEach(b => b.onclick = async () => {
                await fetch(`/video/api/friends/${b.dataset.fid}/decline`, { method: 'POST' });
                scRefreshFriendsNavBadge(); render();
            });
            body.querySelectorAll('.sc-fr-del').forEach(b => b.onclick = async () => {
                if (!confirm('フレンドを解除しますか？')) return;
                await fetch(`/video/api/friends/${b.dataset.uid}`, { method: 'DELETE' });
                render();
            });
            const saveSettings = async () => {
                await fetch('/video/api/friends/settings', {
                    method: 'PUT', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        allow_friend_watch_party: body.querySelector('#sc-fr-set-wp').checked,
                        show_online_status: body.querySelector('#sc-fr-set-online').checked,
                        allow_friend_requests: body.querySelector('#sc-fr-set-req').checked
                    })
                });
                scShowFloatingToast('保存しました', '#10b981');
            };
            body.querySelector('#sc-fr-set-wp').onchange = saveSettings;
            body.querySelector('#sc-fr-set-online').onchange = saveSettings;
            body.querySelector('#sc-fr-set-req').onchange = saveSettings;
        };
        render();
    }

    async function openWpInvitePickerModal({ roomId = '', videoId = '', videoTitle = '', onRoomReady = null, onCreateNew = null } = {}) {
        let modal = document.getElementById('sc-wp-picker-modal');
        if (modal) modal.remove();
        modal = document.createElement('div');
        modal.id = 'sc-wp-picker-modal';
        modal.style.cssText = 'position:fixed;inset:0;z-index:2147483641;background:rgba(2,6,14,0.78);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:16px;';
        modal.innerHTML = `
            <div style="width:min(480px,100%);max-height:85vh;overflow-y:auto;background:#0d1526;border:1px solid rgba(14,165,233,0.35);border-radius:18px;padding:20px;color:#f8fafc;box-shadow:0 24px 60px rgba(0,0,0,0.7);">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">
                    <h3 style="margin:0;font-size:16px;font-weight:800;">同時視聴</h3>
                    <button type="button" id="sc-wpp-close" style="background:rgba(255,255,255,0.08);border:0;color:#cbd5e1;width:32px;height:32px;border-radius:999px;cursor:pointer;"><i class="fas fa-times"></i></button>
                </div>
                ${onCreateNew ? `
                    <div style="margin-bottom:14px;padding-bottom:12px;border-bottom:1px solid rgba(255,255,255,0.1);display:flex;gap:8px;flex-wrap:wrap;">
                        <button type="button" id="sc-wpp-create-room" style="flex:1;min-width:180px;padding:9px 14px;border-radius:10px;border:0;background:#0ea5e9;color:#050a14;font-weight:800;font-size:12.5px;cursor:pointer;">${roomId ? 'ルーム管理・QR表示' : 'リンク・QRで開始'}</button>
                    </div>
                ` : ''}
                <div id="sc-wpp-body" style="font-size:13px;color:#cbd5e1;">読み込み中...</div>
            </div>
        `;
        document.body.appendChild(modal);
        modal.querySelector('#sc-wpp-close').onclick = () => modal.remove();
        modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
        const createBtn = modal.querySelector('#sc-wpp-create-room');
        if (createBtn && typeof onCreateNew === 'function') {
            createBtn.onclick = () => { modal.remove(); onCreateNew(); };
        }

        const body = modal.querySelector('#sc-wpp-body');
        const tk = localStorage.getItem('token');
        const authHdrs = (tk && tk !== 'cookie-session') ? { 'Authorization': `Bearer ${tk}` } : {};
        const roomQ = roomId ? `&roomId=${encodeURIComponent(roomId)}` : '';
        const res = await fetch(`/video/api/presence/devices?excludeDeviceId=${encodeURIComponent(scGetDeviceId())}${roomQ}`, {
            headers: authHdrs,
            credentials: 'same-origin'
        });
        if (!res.ok) {
            body.innerHTML = '<div style="padding:18px;text-align:center;color:#f87171;">ログインが必要です</div>';
            return;
        }
        const d = await res.json();
        const own = d.ownDevices || [];
        const friends = [...(d.onlineFriends || []), ...(d.offlineFriends || [])];
        const platLabel = (p) => p === 'windows' ? 'Windows' : (p === 'android_tv' ? 'TV' : (p === 'android' ? 'Android' : (p === 'ipad' ? 'iPad' : 'Web')));

        body.innerHTML = `
            <div style="margin-bottom:16px;">
                <div style="font-size:12px;font-weight:800;color:#38bdf8;margin-bottom:6px;">自分の端末</div>
                ${own.length ? own.map(dev => {
                    const joined = Boolean(dev.inParty);
                    const rowBg = joined ? 'rgba(14,165,233,0.16)' : 'rgba(16,185,129,0.08)';
                    const rowBd = joined ? 'rgba(56,189,248,0.55)' : 'rgba(16,185,129,0.30)';
                    return `
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 11px;border-radius:11px;background:${rowBg};border:1px solid ${rowBd};margin-bottom:6px;">
                        <div style="min-width:0;">
                            <div style="display:flex;align-items:center;gap:6px;font-weight:700;">
                                <span style="width:8px;height:8px;border-radius:50%;background:${joined ? '#38bdf8' : '#10b981'};flex-shrink:0;"></span>
                                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(dev.deviceName)}</span>
                            </div>
                            <div style="font-size:11px;color:${joined ? '#7dd3fc' : '#6ee7b7'};margin-top:2px;">${platLabel(dev.platform)} · ${joined ? (dev.isPartyHost ? '参加中 · ホスト' : '参加中') : 'オンライン'}</div>
                        </div>
                        ${joined
                            ? `<span style="padding:5px 11px;border-radius:9px;background:rgba(14,165,233,0.25);border:1px solid rgba(56,189,248,0.55);color:#7dd3fc;font-weight:800;font-size:11.5px;white-space:nowrap;">参加中</span>`
                            : `<button type="button" class="sc-wpp-own" data-dev="${escapeHtml(dev.deviceId)}" style="padding:6px 13px;border-radius:9px;border:0;background:#10b981;color:#050a14;font-weight:800;font-size:12px;cursor:pointer;white-space:nowrap;">招待する</button>`
                        }
                    </div>`;
                }).join('') : '<div style="font-size:12px;color:#94a3b8;padding:6px 0;">オンラインの端末はありません</div>'}
            </div>
            <div>
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                    <span style="font-size:12px;font-weight:800;color:#e2e8f0;">フレンド</span>
                    <button type="button" id="sc-wpp-open-friends" style="background:transparent;border:0;color:#38bdf8;font-size:11.5px;font-weight:700;cursor:pointer;">管理</button>
                </div>
                ${friends.length ? friends.map(f => {
                    const joined = Boolean(f.inParty);
                    const pending = Boolean(f.invitePending);
                    const canInv = Boolean(f.canInvite && !joined && !pending);
                    const rowBg = joined ? 'rgba(14,165,233,0.16)' : (pending ? 'rgba(245,158,11,0.12)' : (canInv ? 'rgba(16,185,129,0.08)' : 'rgba(255,255,255,0.03)'));
                    const rowBd = joined ? 'rgba(56,189,248,0.55)' : (pending ? 'rgba(245,158,11,0.40)' : (canInv ? 'rgba(16,185,129,0.30)' : 'rgba(255,255,255,0.08)'));
                    const dotCol = joined ? '#38bdf8' : (f.online ? '#10b981' : '#475569');
                    const subText = joined
                        ? (f.isPartyHost ? '参加中 · ホスト' : '参加中')
                        : (pending ? '招待送信済み' : `${f.online ? 'オンライン' : 'オフライン'}${!f.allowFriendWatchParty ? ' · 同時視聴オフ' : ''}`);
                    const subCol = joined ? '#7dd3fc' : (pending ? '#fcd34d' : '#94a3b8');
                    let actionHtml = '';
                    if (joined) {
                        actionHtml = `<span style="padding:5px 11px;border-radius:9px;background:rgba(14,165,233,0.25);border:1px solid rgba(56,189,248,0.55);color:#7dd3fc;font-weight:800;font-size:11.5px;white-space:nowrap;">参加中</span>`;
                    } else if (pending) {
                        actionHtml = `<span style="padding:5px 11px;border-radius:9px;background:rgba(245,158,11,0.20);border:1px solid rgba(245,158,11,0.45);color:#fcd34d;font-weight:800;font-size:11.5px;white-space:nowrap;">招待済み</span>`;
                    } else if (canInv) {
                        actionHtml = `<button type="button" class="sc-wpp-friend" data-uid="${f.userId}" style="padding:6px 13px;border-radius:9px;border:0;background:#10b981;color:#050a14;font-weight:800;font-size:12px;cursor:pointer;white-space:nowrap;">招待する</button>`;
                    } else {
                        actionHtml = `<button type="button" disabled style="padding:6px 12px;border-radius:9px;border:0;background:rgba(255,255,255,0.08);color:#64748b;font-weight:700;font-size:11.5px;cursor:not-allowed;white-space:nowrap;">${!f.allowFriendWatchParty ? 'オフ' : '不可'}</button>`;
                    }
                    return `
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 11px;border-radius:11px;background:${rowBg};border:1px solid ${rowBd};margin-bottom:6px;">
                        <div style="min-width:0;">
                            <div style="display:flex;align-items:center;gap:6px;font-weight:700;">
                                <span style="width:8px;height:8px;border-radius:50%;background:${dotCol};flex-shrink:0;"></span>
                                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(f.displayName)}</span>
                            </div>
                            <div style="font-size:11px;color:${subCol};margin-top:2px;">${subText}</div>
                        </div>
                        ${actionHtml}
                    </div>`;
                }).join('') : '<div style="font-size:12px;color:#94a3b8;padding:6px 0;">フレンドはいません</div>'}
            </div>
        `;

        body.querySelector('#sc-wpp-open-friends').onclick = () => { modal.remove(); window.location.href = '/video/friends.html'; };
        const sendInvite = async (payload) => {
            const r2 = await fetch('/video/api/watch-party/invite', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHdrs },
                credentials: 'same-origin',
                body: JSON.stringify({
                    roomId, videoId, videoTitle,
                    fromDeviceId: scGetDeviceId(),
                    fromDeviceName: scDetectWebDeviceName(),
                    ...payload
                })
            });
            const j2 = await r2.json().catch(() => ({}));
            if (r2.ok && j2.ok) {
                scShowFloatingToast(j2.message || '送信しました', '#10b981');
                if (typeof onRoomReady === 'function' && j2.roomId) onRoomReady(j2.roomId);
                modal.remove();
            } else {
                scShowFloatingToast(j2.error || '送信に失敗しました', '#ef4444');
            }
        };
        body.querySelectorAll('.sc-wpp-own').forEach(b => b.onclick = () => sendInvite({ targetType: 'own_device', targetDeviceId: b.dataset.dev }));
        body.querySelectorAll('.sc-wpp-friend').forEach(b => b.onclick = () => sendInvite({ targetType: 'friend', targetUserId: Number(b.dataset.uid) }));
    }

    (async function bootWebPresence() {
        try {
            if (window.location.pathname.includes('login.html') || window.location.pathname.includes('tv.html')) return;
            const res = await fetch('/video/api/auth/me', { cache: 'no-store' });
            if (!res.ok) return;
            const me = await res.json().catch(() => null);
            if (!me || !me.loggedIn || !me.id) return;
            scPresenceState.user = me;
            scInjectFriendsHeaderButton();
            scConnectPresenceWs();
            scPresenceState.hbTimer = setInterval(() => {
                if (scPresenceState.ws && scPresenceState.ws.readyState === WebSocket.OPEN) {
                    scPresenceState.ws.send(JSON.stringify({
                        type: 'presence_update',
                        deviceId: scGetDeviceId(),
                        deviceName: scDetectWebDeviceName(),
                        platform: (/iPad/i.test(navigator.userAgent) ? 'ipad' : 'web'),
                        activity: scGetCurrentWebActivity()
                    }));
                }
            }, 25000);
        } catch {}
    })();

    // ==========================================
    // Web 詳細クライアントエラー自動収集テレメトリ (XHR / fetch / JS / Promise / Video / Resource)
    // ==========================================
    (function initWebDetailedErrorCollector() {
        if (window.__scErrCollectorInit) return;
        window.__scErrCollectorInit = true;

        const queue = [];
        const recentFp = new Map();
        const breadcrumbs = [];
        const MAX_BREADCRUMBS = 15;
        let flushTimer = null;

        function pushCrumb(type, detail) {
            breadcrumbs.push({ t: new Date().toISOString().slice(11, 23), type, detail: String(detail || '').slice(0, 140) });
            if (breadcrumbs.length > MAX_BREADCRUMBS) breadcrumbs.shift();
        }
        pushCrumb('page', location.pathname + location.search);

        function isIgnoredUrl(u) {
            const s = String(u || '');
            if (!s) return false;
            if (s.includes('/api/client-errors/report')) return true;
            if (/google-analytics\.com|googletagmanager\.com|doubleclick\.net/i.test(s)) return true;
            return false;
        }

        function snapshotMediaContext() {
            const ctx = {
                viewport: `${window.innerWidth}x${window.innerHeight}`,
                online: navigator.onLine,
                deviceId: scGetDeviceId(),
                tabSessionId: scGetTabSessionId(),
                breadcrumbs: breadcrumbs.slice(-10)
            };
            try {
                const p = new URLSearchParams(location.search);
                if (p.get('id')) ctx.videoId = p.get('id');
                if (p.get('party')) ctx.partyRoomId = p.get('party');
                const v = document.querySelector('video');
                if (v) {
                    ctx.videoCurrentTime = Number((v.currentTime || 0).toFixed(2));
                    ctx.videoDuration = Number.isFinite(v.duration) ? Number(v.duration.toFixed(2)) : 0;
                    ctx.videoPaused = Boolean(v.paused);
                    ctx.videoReadyState = v.readyState;
                    ctx.videoNetworkState = v.networkState;
                    if (v.buffered && v.buffered.length > 0) {
                        ctx.videoBufferedEnd = Number(v.buffered.end(v.buffered.length - 1).toFixed(2));
                    }
                    if (v.error) {
                        ctx.mediaErrorCode = v.error.code;
                        ctx.mediaErrorMessage = v.error.message || '';
                    }
                }
                const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
                if (conn) ctx.connection = `${conn.effectiveType || ''} dl=${conn.downlink || ''}`;
            } catch {}
            return ctx;
        }

        function flushErrors(useBeacon = false) {
            clearTimeout(flushTimer);
            flushTimer = null;
            if (!queue.length) return;
            const batch = queue.splice(0, 20);
            const payload = JSON.stringify({ events: batch });
            const endpoint = '/video/api/client-errors/report';
            try {
                if (useBeacon && navigator.sendBeacon) {
                    const blob = new Blob([payload], { type: 'application/json' });
                    if (navigator.sendBeacon(endpoint, blob)) return;
                }
                const rawFetch = window.__scOrigFetchForErr || window.fetch;
                rawFetch(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'same-origin',
                    keepalive: true,
                    body: payload
                }).catch(() => {});
            } catch {}
        }

        function reportClientError(ev) {
            try {
                if (!ev || isIgnoredUrl(ev.url)) return;
                const now = Date.now();
                const fp = `${ev.category || ''}|${ev.httpStatus || 0}|${String(ev.url || '').split('?')[0]}|${String(ev.message || '').slice(0, 100)}`;
                const prev = recentFp.get(fp);
                if (prev && (now - prev) < 4000) return;
                recentFp.set(fp, now);
                if (recentFp.size > 80) recentFp.clear();

                const isIpad = /iPad/i.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
                queue.push({
                    platform: isIpad ? 'ipad' : 'web',
                    category: ev.category || 'js_error',
                    level: ev.level || 'error',
                    message: String(ev.message || '').slice(0, 1000),
                    url: String(ev.url || '').slice(0, 900),
                    pageUrl: location.href.slice(0, 450),
                    httpMethod: ev.httpMethod || '',
                    httpStatus: Number(ev.httpStatus) || 0,
                    stack: String(ev.stack || '').slice(0, 3500),
                    deviceInfo: `${scDetectWebDeviceName()} ${window.innerWidth}x${window.innerHeight}`,
                    sessionId: scGetTabSessionId(),
                    context: { ...snapshotMediaContext(), ...(ev.context || {}) }
                });
                if (queue.length >= 10) flushErrors(false);
                else if (!flushTimer) flushTimer = setTimeout(() => flushErrors(false), 3500);
            } catch {}
        }

        // 1. fetch エラー捕捉 (HTTP >= 400 & ネットワーク障害)
        if (typeof window.fetch === 'function') {
            const prevFetch = window.fetch.bind(window);
            window.__scOrigFetchForErr = prevFetch;
            window.fetch = function (input, init) {
                const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
                const t0 = Date.now();
                if (isIgnoredUrl(urlStr)) return prevFetch(input, init);
                return prevFetch(input, init).then((res) => {
                    if (res && res.status >= 400) {
                        // 変換待機中の HEAD master.m3u8 404 ポーリングは正常動作のためエラー送信しない
                        if (res.status === 404 && method === 'HEAD' && /\/master\.m3u8(?:$|\?)/i.test(urlStr)) {
                            return res;
                        }
                        const latencyMs = Date.now() - t0;
                        pushCrumb('fetch_err', `${res.status} ${method} ${urlStr.slice(0, 90)}`);
                        const clone = res.clone();
                        clone.text().then((txt) => {
                            reportClientError({
                                category: 'http',
                                level: res.status >= 500 ? 'error' : 'warn',
                                message: `HTTP ${res.status} ${method} ${urlStr}`,
                                url: urlStr,
                                httpMethod: method,
                                httpStatus: res.status,
                                context: { latencyMs, responseSnippet: String(txt || '').slice(0, 360) }
                            });
                        }).catch(() => {
                            reportClientError({
                                category: 'http',
                                level: res.status >= 500 ? 'error' : 'warn',
                                message: `HTTP ${res.status} ${method} ${urlStr}`,
                                url: urlStr,
                                httpMethod: method,
                                httpStatus: res.status,
                                context: { latencyMs }
                            });
                        });
                    }
                    return res;
                }, (err) => {
                    if (!err || err.name !== 'AbortError') {
                        const latencyMs = Date.now() - t0;
                        reportClientError({
                            category: 'network',
                            level: 'error',
                            message: `Fetch失敗 ${method} ${urlStr}: ${err && err.message ? err.message : err}`,
                            url: urlStr,
                            httpMethod: method,
                            stack: err && err.stack ? err.stack : '',
                            context: { latencyMs }
                        });
                    }
                    throw err;
                });
            };
        }

        // 2. XMLHttpRequest エラー捕捉 (Video.js VHS / HLS.js の .m3u8 / .ts 403・404 を完全捕捉!)
        if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
            const origOpen = XMLHttpRequest.prototype.open;
            const origSend = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.open = function (method, url) {
                this.__scMethod = String(method || 'GET').toUpperCase();
                this.__scUrl = String(url || '');
                return origOpen.apply(this, arguments);
            };
            XMLHttpRequest.prototype.send = function () {
                const xhr = this;
                const url = xhr.__scUrl || '';
                const method = xhr.__scMethod || 'GET';
                if (!isIgnoredUrl(url)) {
                    const t0 = Date.now();
                    xhr.addEventListener('loadend', () => {
                        const st = Number(xhr.status || 0);
                        if (st >= 400) {
                            const latencyMs = Date.now() - t0;
                            let snippet = '';
                            try {
                                if (!xhr.responseType || xhr.responseType === 'text') snippet = String(xhr.responseText || '').slice(0, 360);
                            } catch {}
                            pushCrumb('xhr_err', `${st} ${method} ${url.slice(0, 90)}`);
                            reportClientError({
                                category: 'xhr',
                                level: st >= 500 ? 'error' : 'warn',
                                message: `XHR ${st} ${method} ${url}`,
                                url,
                                httpMethod: method,
                                httpStatus: st,
                                context: { latencyMs, responseType: xhr.responseType || 'text', responseSnippet: snippet }
                            });
                        }
                    });
                    xhr.addEventListener('error', () => {
                        reportClientError({
                            category: 'xhr',
                            level: 'error',
                            message: `XHR ネットワークエラー ${method} ${url}`,
                            url,
                            httpMethod: method,
                            context: { latencyMs: Date.now() - t0 }
                        });
                    });
                    xhr.addEventListener('timeout', () => {
                        reportClientError({
                            category: 'xhr',
                            level: 'warn',
                            message: `XHR タイムアウト ${method} ${url}`,
                            url,
                            httpMethod: method,
                            context: { latencyMs: Date.now() - t0 }
                        });
                    });
                }
                return origSend.apply(this, arguments);
            };
        }

        // 3. JS未捕捉エラー & リソース読込エラー & Videoメディアエラー
        window.addEventListener('error', (ev) => {
            if (ev && ev.target && ev.target !== window) {
                const tag = String(ev.target.tagName || '').toLowerCase();
                const src = ev.target.currentSrc || ev.target.src || ev.target.href || '';
                if (!src || isIgnoredUrl(src)) return;
                if (tag === 'video' || tag === 'audio') {
                    const merr = ev.target.error;
                    reportClientError({
                        category: 'player_error',
                        level: 'error',
                        message: `MediaError(${merr ? merr.code : '?'}) ${merr && merr.message ? merr.message : ''} src=${src}`,
                        url: src
                    });
                } else if (tag === 'script' || tag === 'link') {
                    reportClientError({
                        category: 'resource_error',
                        level: 'error',
                        message: `Resource load failed <${tag}> ${src}`,
                        url: src
                    });
                }
                return;
            }
            reportClientError({
                category: 'js_error',
                level: 'error',
                message: (ev && ev.message) || 'Script error',
                url: (ev && ev.filename) || location.href,
                stack: (ev && ev.error && ev.error.stack) || `${ev && ev.filename}:${ev && ev.lineno}:${ev && ev.colno}`
            });
        }, true);

        // 4. Unhandled Promise Rejection
        window.addEventListener('unhandledrejection', (ev) => {
            const r = ev && ev.reason;
            const msg = r && r.message ? r.message : String(r || 'Unhandled rejection');
            if (msg.includes('AbortError')) return;
            reportClientError({
                category: 'unhandled_rejection',
                level: 'error',
                message: msg,
                stack: (r && r.stack) ? r.stack : ''
            });
        });

        // 5. console.error フック
        const origConsoleErr = console.error.bind(console);
        console.error = function (...args) {
            try {
                const text = args.map(a => {
                    if (a instanceof Error) return a.message + (a.stack ? '\n' + a.stack : '');
                    if (typeof a === 'object') { try { return JSON.stringify(a).slice(0, 300); } catch { return String(a); } }
                    return String(a);
                }).join(' ');
                if (text && !isIgnoredUrl(text)) {
                    reportClientError({
                        category: 'console_error',
                        level: 'error',
                        message: text.slice(0, 900)
                    });
                }
            } catch {}
            return origConsoleErr(...args);
        };

        document.addEventListener('click', (e) => {
            const btn = e.target && e.target.closest ? e.target.closest('button, a') : null;
            if (btn) pushCrumb('click', (btn.id || btn.textContent || '').trim().slice(0, 60));
        }, true);
        window.addEventListener('pagehide', () => flushErrors(true));
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') flushErrors(true);
        });

        window.scReportClientError = reportClientError;
    })();

    window.scGetDeviceId = scGetDeviceId;
    window.scGetTabSessionId = scGetTabSessionId;
    window.scIsWebStayMode = scIsWebStayMode;
    window.scLinkifyText = scLinkifyText;
    window.scBuildAppDeepLink = buildStreamCastAppDeepLink;
    window.scSafeFetchJson = scSafeFetchJson;
    window.scSafeRedirectUrl = scSafeRedirectUrl;
    window.scSafePathPart = scSafePathPart;
    window.escapeHtml = window.escapeHtml || escapeHtml;
    window.scEscapeHtml = escapeHtml;
    window.getCardThumbUrl = getCardThumbUrl;
    window.getMaxRatingPref = getMaxRatingPref;
    window.setMaxRatingPref = setMaxRatingPref;
    window.getActiveProfile = getActiveProfile;
    window.setActiveProfile = setActiveProfile;
    window.scLogout = scLogout;
    window.attachSearchAutocomplete = attachSearchAutocomplete;
    window.openProfileSwitcherModal = openProfileSwitcherModal;
    window.applyActiveProfileBadgeToPage = applyActiveProfileBadgeToPage;
    window.openQuickCommandPalette = openQuickCommandPalette;
    window.openFriendsModal = openFriendsModal;
    window.openWpInvitePickerModal = openWpInvitePickerModal;
})();
