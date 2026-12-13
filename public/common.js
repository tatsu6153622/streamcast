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

    function getCardThumbUrl(videoId) {
        if (!videoId) return '/video/default_thumb.jpg';
        return `/video/stream/${encodeURIComponent(videoId)}/thumb_sm.webp`;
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
                            <img src="${getCardThumbUrl(v.id)}" loading="lazy" decoding="async" onerror="this.src='/video/default_thumb.jpg'" class="w-12 aspect-video rounded object-cover bg-black shrink-0">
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
                            <option value="all">年齢制限なし (すべて表示)</option>
                            <option value="G">全年齢 (G・キッズ向け)</option>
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
                            <input id="sc-prof-edit-kids" type="checkbox" class="accent-emerald-500"> キッズ (G固定)
                        </label>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input id="sc-prof-edit-pin" type="password" inputmode="numeric" maxlength="4" placeholder="新しい4桁PIN (変更時のみ)" class="bg-black/60 border border-white/15 rounded-lg px-3 py-2 text-white font-mono">
                        <label class="flex items-center gap-1.5 cursor-pointer text-gray-300 px-1">
                            <input id="sc-prof-edit-clearpin" type="checkbox" class="accent-red-500"> PINロックを解除
                        </label>
                    </div>
                    <div class="flex justify-end gap-2">
                        <button type="button" id="sc-prof-edit-save" class="px-4 py-1.5 bg-[#0ea5e9] hover:bg-[#0284c7] text-white font-bold rounded-lg">変更を保存</button>
                    </div>
                </div>

                <!-- 新規追加 -->
                <details class="border-t border-white/10 pt-3.5">
                    <summary class="text-xs font-bold text-sky-400 cursor-pointer select-none"><i class="fas fa-plus-circle mr-1"></i> 新しいプロフィールを追加（家族用・キッズ用など）</summary>
                    <div class="mt-3 space-y-2.5 text-xs">
                        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <input id="sc-prof-new-name" type="text" maxlength="24" placeholder="プロフィール名 (例: キッズ)" class="bg-black/50 border border-white/15 rounded-lg px-3 py-2 text-white">
                            <select id="sc-prof-new-rating" class="bg-black/50 border border-white/15 rounded-lg px-3 py-2 text-white">
                                <option value="all">年齢制限なし (すべて表示)</option>
                                <option value="G">全年齢 (G / キッズ安全)</option>
                                <option value="PG12">PG12 以下</option>
                                <option value="R15">R15+ 以下</option>
                            </select>
                        </div>
                        <div class="flex flex-wrap items-center gap-3 text-gray-300">
                            <label class="flex items-center gap-1.5 cursor-pointer">
                                <input id="sc-prof-new-kids" type="checkbox" class="accent-emerald-500"> キッズプロフィール (自動でG固定)
                            </label>
                            <input id="sc-prof-new-pin" type="password" inputmode="numeric" maxlength="4" placeholder="切替PIN (4桁任意)" class="bg-black/50 border border-white/15 rounded-lg px-2.5 py-1.5 text-white font-mono w-36">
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

    // TV / 10-foot リモコン・十字キー空間フォーカスナビゲーション (D-pad対応)
    function initTvDpadNavigation() {
        if (window.__scTvDpadBound) return;
        window.__scTvDpadBound = true;

        const style = document.createElement('style');
        style.textContent = `
            body.sc-tv-mode :focus-visible,
            body.sc-tv-mode .sc-tv-focused {
                outline: 3px solid #38bdf8 !important;
                outline-offset: 3px !important;
                box-shadow: 0 0 0 6px rgba(56, 189, 248, 0.28) !important;
                border-radius: 10px;
            }
        `;
        document.head.appendChild(style);

        function getFocusables() {
            const nodes = Array.from(document.querySelectorAll('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"]), .video-card, .poster-card, .series-card'));
            return nodes.filter(el => {
                const r = el.getBoundingClientRect();
                if (r.width < 12 || r.height < 12) return false;
                const st = getComputedStyle(el);
                return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
            });
        }

        function findNearest(current, dir) {
            const list = getFocusables();
            if (list.length === 0) return null;
            if (!current || !list.includes(current)) return list[0];
            const cr = current.getBoundingClientRect();
            const cx = cr.left + cr.width / 2;
            const cy = cr.top + cr.height / 2;
            let best = null;
            let bestScore = Infinity;

            for (const el of list) {
                if (el === current) continue;
                const r = el.getBoundingClientRect();
                const ex = r.left + r.width / 2;
                const ey = r.top + r.height / 2;
                const dx = ex - cx;
                const dy = ey - cy;

                if (dir === 'ArrowRight' && dx <= 8) continue;
                if (dir === 'ArrowLeft' && dx >= -8) continue;
                if (dir === 'ArrowDown' && dy <= 8) continue;
                if (dir === 'ArrowUp' && dy >= -8) continue;

                const primary = (dir === 'ArrowRight' || dir === 'ArrowLeft') ? Math.abs(dx) : Math.abs(dy);
                const secondary = (dir === 'ArrowRight' || dir === 'ArrowLeft') ? Math.abs(dy) : Math.abs(dx);
                const score = primary + secondary * 2.4;
                if (score < bestScore) {
                    bestScore = score;
                    best = el;
                }
            }
            return best;
        }

        document.addEventListener('keydown', (e) => {
            const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
            if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
            // 動画プレイヤー再生中の watch.html では左右/上下キーはプレイヤーシーク・音量に譲る
            if (window.location.pathname.includes('watch.html') && document.querySelector('.video-js') && !e.shiftKey) return;

            if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
                const next = findNearest(document.activeElement, e.key);
                if (next) {
                    e.preventDefault();
                    document.body.classList.add('sc-tv-mode');
                    document.querySelectorAll('.sc-tv-focused').forEach(n => n.classList.remove('sc-tv-focused'));
                    if (!next.hasAttribute('tabindex') && !['A', 'BUTTON'].includes(next.tagName)) {
                        next.setAttribute('tabindex', '0');
                    }
                    next.classList.add('sc-tv-focused');
                    next.focus({ preventScroll: false });
                    next.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
                }
            } else if (e.key === 'Enter' && document.body.classList.contains('sc-tv-mode')) {
                const active = document.activeElement;
                if (active && active !== document.body && !['A', 'BUTTON'].includes(active.tagName)) {
                    e.preventDefault();
                    active.click();
                }
            }
        });

        document.addEventListener('pointerdown', () => {
            if (document.body.classList.contains('sc-tv-mode')) {
                document.body.classList.remove('sc-tv-mode');
                document.querySelectorAll('.sc-tv-focused').forEach(n => n.classList.remove('sc-tv-focused'));
            }
        }, { passive: true });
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
                            thumb: getCardThumbUrl(v.id),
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
                    <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0"></span>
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

        const connect = () => {
            if (intentionalLeave) return;
            const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
            const sock = new WebSocket(`${proto}//${location.host}/video/ws`);
            ws = sock;
            sock.onopen = () => {
                sock.send(JSON.stringify({
                    type: 'party_join',
                    roomId,
                    clientId,
                    browsing: true,
                    videoId: lastVideoId,
                    token: localStorage.getItem('token') || ''
                }));
            };
            sock.onmessage = (ev) => {
                try {
                    const msg = JSON.parse(ev.data);
                    if (msg.type === 'party_welcome') {
                        isHost = Boolean(msg.isHost);
                        if (msg.videoId) lastVideoId = msg.videoId;
                        updateBarUI();
                    } else if (msg.type === 'party_members') {
                        memberCount = msg.count || 1;
                        if (msg.videoId) lastVideoId = msg.videoId;
                        isHost = Boolean(msg.hostClientId && msg.hostClientId === clientId);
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
        if (/\/(?:watch|login|register)\.html(?:$|\?)/.test(path)) return;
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
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ position: pos }),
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

        const attachStreamUrl = async (url, resumeTime) => {
            if (closed || !url) return;
            destroyMiniHls();
            if (state.isMusicMode && state.audioUrl) {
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
            if (HlsCtor && HlsCtor.isSupported()) {
                const inst = new HlsCtor({
                    enableWorker: true,
                    startPosition: isLive ? -1 : Math.max(0, Number(resumeTime) || 0),
                    capLevelToPlayerSize: true,
                    autoStartLoad: true,
                    maxBufferLength: isLive ? 8 : 18,
                    maxMaxBufferLength: isLive ? 16 : 32,
                    backBufferLength: 10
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
                            const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
                            const r = await fetch(`/video/api/videos/${encodeURIComponent(state.videoId)}`, { headers });
                            if (r.ok) {
                                const v = await r.json();
                                if (v && v.stream_token) {
                                    const freshUrl = `/video/stream/${encodeURIComponent(state.videoId)}/master.m3u8?st=${encodeURIComponent(v.stream_token)}`;
                                    state.hlsUrl = freshUrl;
                                    persistState({ hlsUrl: freshUrl });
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
        if (/\/(?:login|register)\.html(?:$|\?)/.test(path)) {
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
                } else if (/\/(?:login|register)\.html(?:$|\?)/.test(dest.pathname)) {
                    shell.breakOut(dest.href);
                } else {
                    shell.navigateFrame(dest.href);
                }
            } catch (err) {}
        }, true);

        return true;
    }

    const scOnDomReady = () => {
        injectGlobalResponsiveStyles();
        initTvDpadNavigation();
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

    window.scSafeFetchJson = scSafeFetchJson;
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
})();
