/**
 * StreamCast Unified Dialog & Cohesive Neutral Dark Theme
 * Replaces browser alert/confirm/prompt with clean modal windows and harmonizes surface colors.
 */
(function() {
    if (!document.getElementById('sc-unified-theme-style')) {
        const style = document.createElement('style');
        style.id = 'sc-unified-theme-style';
        style.textContent = `
            /* 落ち着いたダークトーンへ統一（過度な紺・ネオン彩度を抑制） */
            body {
                background-color: #0b0d11 !important;
                color: #eef1f5;
            }
            /* ネイビー系サーフェスをニュートラルなスレートへ統一 */
            .bg-\\[\\#080d1a\\], .bg-\\[\\#090d16\\], .bg-\\[\\#00050d\\], .bg-\\[\\#0b1220\\] {
                background-color: #0b0d11 !important;
            }
            .bg-\\[\\#0e1626\\], .bg-\\[\\#0f172a\\], .bg-\\[\\#10192b\\] {
                background-color: #12151c !important;
            }
            .bg-\\[\\#0e1626\\]\\/90, .bg-\\[\\#090d16\\]\\/95, .bg-\\[\\#0f172a\\]\\/95 {
                background-color: rgba(18, 21, 28, 0.96) !important;
            }
            .bg-\\[\\#141e33\\], .bg-\\[\\#161f30\\], .bg-\\[\\#16223b\\], .bg-\\[\\#121927\\], .bg-\\[\\#1c273e\\] {
                background-color: #171a22 !important;
            }
            .border-\\[\\#1f2d47\\] {
                border-color: rgba(255, 255, 255, 0.09) !important;
            }
            .divide-\\[\\#1f2d47\\] > :not([hidden]) ~ :not([hidden]) {
                border-color: rgba(255, 255, 255, 0.08) !important;
            }
            /* 主張の強いシャドウや大げさなボタン拡大を抑制 */
            button.hover\\:scale-105:hover, button.hover\\:scale-\\[1\\.01\\]:hover,
            a.hover\\:scale-105:hover, a.hover\\:scale-\\[1\\.01\\]:hover {
                transform: none !important;
            }
            #sc-dialog-overlay {
                animation: scFadeIn 0.14s ease-out;
            }
            #sc-dialog-card {
                animation: scPopIn 0.16s cubic-bezier(0.16, 1, 0.3, 1);
            }
            @keyframes scFadeIn {
                from { opacity: 0; }
                to { opacity: 1; }
            }
            @keyframes scPopIn {
                from { opacity: 0; transform: translateY(6px) scale(0.985); }
                to { opacity: 1; transform: translateY(0) scale(1); }
            }
            @keyframes scToastIn {
                from { opacity: 0; transform: translateY(10px) scale(0.96); }
                to { opacity: 1; transform: translateY(0) scale(1); }
            }
            .sc-toast-item {
                animation: scToastIn 0.18s cubic-bezier(0.16, 1, 0.3, 1);
            }
            /* スクロールバーの落ち着いた統一スタイル */
            ::-webkit-scrollbar { width: 7px; height: 7px; }
            ::-webkit-scrollbar-track { background: transparent; }
            ::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.14); border-radius: 9999px; }
            ::-webkit-scrollbar-thumb:hover { background: rgba(56, 189, 248, 0.55); }
        `;
        document.head.appendChild(style);
    }

    let overlayEl = null;
    let activeResolver = null;
    let activeMode = 'alert';

    function ensureModal() {
        if (overlayEl) return overlayEl;
        if (!document.body) return null;

        overlayEl = document.createElement('div');
        overlayEl.id = 'sc-dialog-overlay';
        overlayEl.className = 'fixed inset-0 z-[10050] hidden items-center justify-center p-4 bg-black/75 backdrop-blur-sm';
        overlayEl.innerHTML = `
            <div id="sc-dialog-card" role="dialog" aria-modal="true" class="w-full max-w-md rounded-xl bg-[#181b22] border border-white/12 shadow-2xl overflow-hidden text-sm text-gray-100">
                <div class="px-5 py-3.5 border-b border-white/10 flex items-center justify-between bg-[#14171d]">
                    <div class="flex items-center gap-2.5 min-w-0">
                        <span id="sc-dialog-icon" class="w-6 h-6 rounded-md flex items-center justify-center text-xs flex-shrink-0 bg-[#0ea5e9]/15 text-[#38bdf8]">
                            <i class="fas fa-info-circle"></i>
                        </span>
                        <h3 id="sc-dialog-title" class="font-bold text-sm text-white truncate">お知らせ</h3>
                    </div>
                    <button type="button" id="sc-dialog-close" class="w-7 h-7 rounded-md text-gray-400 hover:text-white hover:bg-white/10 flex items-center justify-center text-xs transition-colors">
                        <i class="fas fa-times"></i>
                    </button>
                </div>
                <div class="p-5 space-y-3">
                    <p id="sc-dialog-message" class="text-[13px] text-gray-200 leading-relaxed whitespace-pre-line break-words"></p>
                    <input id="sc-dialog-input" type="text" class="hidden w-full bg-[#0d0f14] border border-white/15 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-[#0ea5e9]">
                </div>
                <div class="px-5 py-3 bg-[#14171d] border-t border-white/10 flex items-center justify-end gap-2">
                    <button type="button" id="sc-dialog-cancel" class="hidden px-4 py-1.5 rounded-lg text-xs font-semibold text-gray-300 bg-white/5 hover:bg-white/10 border border-white/10 transition-colors">キャンセル</button>
                    <button type="button" id="sc-dialog-ok" class="px-4 py-1.5 rounded-lg text-xs font-semibold text-white bg-[#0ea5e9] hover:bg-[#0284c7] transition-colors">OK</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlayEl);

        const finish = (result) => {
            overlayEl.classList.add('hidden');
            overlayEl.classList.remove('flex');
            const resolver = activeResolver;
            activeResolver = null;
            if (resolver) resolver(result);
        };

        overlayEl.addEventListener('click', (e) => {
            if (e.target === overlayEl) {
                finish(activeMode === 'confirm' ? false : (activeMode === 'prompt' ? null : undefined));
            }
        });
        document.getElementById('sc-dialog-close').onclick = () => {
            finish(activeMode === 'confirm' ? false : (activeMode === 'prompt' ? null : undefined));
        };
        document.getElementById('sc-dialog-cancel').onclick = () => {
            finish(activeMode === 'prompt' ? null : false);
        };
        document.getElementById('sc-dialog-ok').onclick = () => {
            if (activeMode === 'prompt') {
                finish(document.getElementById('sc-dialog-input').value);
            } else if (activeMode === 'confirm') {
                finish(true);
            } else {
                finish(undefined);
            }
        };
        document.getElementById('sc-dialog-input').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                document.getElementById('sc-dialog-ok').click();
            }
        });
        document.addEventListener('keydown', (e) => {
            if (!overlayEl || overlayEl.classList.contains('hidden')) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                finish(activeMode === 'confirm' ? false : (activeMode === 'prompt' ? null : undefined));
            } else if (e.key === 'Enter' && activeMode === 'alert') {
                e.preventDefault();
                finish(undefined);
            }
        });
        return overlayEl;
    }

    function openDialog({ mode = 'alert', title = 'お知らせ', message = '', defaultValue = '', confirmText = 'OK', cancelText = 'キャンセル', danger = false, variant = '' }) {
        return new Promise((resolve) => {
            const initAndShow = () => {
                const ov = ensureModal();
                if (!ov) { resolve(mode === 'confirm' ? false : null); return; }
                activeMode = mode;
                activeResolver = resolve;

                const titleEl = document.getElementById('sc-dialog-title');
                const msgEl = document.getElementById('sc-dialog-message');
                const inputEl = document.getElementById('sc-dialog-input');
                const cancelBtn = document.getElementById('sc-dialog-cancel');
                const okBtn = document.getElementById('sc-dialog-ok');
                const iconEl = document.getElementById('sc-dialog-icon');

                titleEl.textContent = title;
                msgEl.textContent = String(message ?? '');

                const isError = danger || variant === 'error' || /失敗|エラー|削除|不正/.test(String(title) + String(message));
                if (isError && mode !== 'prompt') {
                    iconEl.className = 'w-6 h-6 rounded-md flex items-center justify-center text-xs flex-shrink-0 bg-red-500/15 text-red-400';
                    iconEl.innerHTML = '<i class="fas fa-exclamation-triangle"></i>';
                } else if (mode === 'confirm') {
                    iconEl.className = 'w-6 h-6 rounded-md flex items-center justify-center text-xs flex-shrink-0 bg-amber-500/15 text-amber-400';
                    iconEl.innerHTML = '<i class="fas fa-question-circle"></i>';
                } else {
                    iconEl.className = 'w-6 h-6 rounded-md flex items-center justify-center text-xs flex-shrink-0 bg-[#0ea5e9]/15 text-[#38bdf8]';
                    iconEl.innerHTML = '<i class="fas fa-info-circle"></i>';
                }

                if (mode === 'prompt') {
                    inputEl.classList.remove('hidden');
                    inputEl.value = defaultValue || '';
                } else {
                    inputEl.classList.add('hidden');
                }

                if (mode === 'confirm' || mode === 'prompt') {
                    cancelBtn.classList.remove('hidden');
                    cancelBtn.textContent = cancelText;
                } else {
                    cancelBtn.classList.add('hidden');
                }

                okBtn.textContent = confirmText;
                okBtn.className = danger
                    ? 'px-4 py-1.5 rounded-lg text-xs font-semibold text-white bg-red-600 hover:bg-red-500 transition-colors'
                    : 'px-4 py-1.5 rounded-lg text-xs font-semibold text-white bg-[#0ea5e9] hover:bg-[#0284c7] transition-colors';

                ov.classList.remove('hidden');
                ov.classList.add('flex');

                setTimeout(() => {
                    if (mode === 'prompt') {
                        inputEl.focus();
                        inputEl.select();
                    } else {
                        okBtn.focus();
                    }
                }, 20);
            };

            if (document.body) initAndShow();
            else document.addEventListener('DOMContentLoaded', initAndShow, { once: true });
        });
    }

    window.uiAlert = function(message, title = 'お知らせ', opts = {}) {
        return openDialog(Object.assign({ mode: 'alert', title, message, confirmText: '閉じる' }, opts));
    };

    window.uiConfirm = function(message, title = '確認', opts = {}) {
        const isDanger = opts.danger !== undefined ? opts.danger : /削除|消去|カット|トリミング/.test(String(message));
        return openDialog(Object.assign({
            mode: 'confirm',
            title,
            message,
            confirmText: isDanger ? '実行する' : 'OK',
            cancelText: 'キャンセル',
            danger: isDanger
        }, opts));
    };

    window.uiPrompt = function(message, defaultValue = '', title = '入力', opts = {}) {
        return openDialog(Object.assign({
            mode: 'prompt',
            title,
            message,
            defaultValue,
            confirmText: '決定',
            cancelText: 'キャンセル'
        }, opts));
    };

    // 非ブロッキング軽量トースト通知 (全ページ共通)
    let toastContainer = null;
    function ensureToastContainer() {
        if (toastContainer && document.body.contains(toastContainer)) return toastContainer;
        if (!document.body) return null;
        toastContainer = document.createElement('div');
        toastContainer.id = 'sc-toast-container';
        toastContainer.className = 'fixed bottom-20 md:bottom-6 right-4 z-[10060] flex flex-col gap-2 max-w-sm w-[calc(100vw-2rem)] pointer-events-none';
        document.body.appendChild(toastContainer);
        return toastContainer;
    }

    window.uiToast = function(message, type = 'info', durationMs = 2800) {
        const show = () => {
            const box = ensureToastContainer();
            if (!box) return;
            while (box.children.length >= 3) {
                box.removeChild(box.firstChild);
            }
            const item = document.createElement('div');
            const palette = type === 'error'
                ? 'border-red-500/40 bg-[#1f1316]/95 text-red-200'
                : (type === 'success'
                    ? 'border-emerald-500/40 bg-[#111f1a]/95 text-emerald-200'
                    : (type === 'warn'
                        ? 'border-amber-500/40 bg-[#1f1a11]/95 text-amber-200'
                        : 'border-white/15 bg-[#181c24]/95 text-gray-100'));
            const icon = type === 'error'
                ? 'fa-circle-exclamation text-red-400'
                : (type === 'success'
                    ? 'fa-circle-check text-emerald-400'
                    : (type === 'warn' ? 'fa-triangle-exclamation text-amber-400' : 'fa-circle-info text-sky-400'));
            item.className = `sc-toast-item pointer-events-auto flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl border shadow-2xl backdrop-blur-md text-xs font-semibold ${palette}`;
            const iEl = document.createElement('i');
            iEl.className = `fas ${icon} shrink-0`;
            const spanEl = document.createElement('span');
            spanEl.className = 'flex-1 leading-snug break-words';
            spanEl.textContent = String(message ?? '');
            item.appendChild(iEl);
            item.appendChild(spanEl);
            box.appendChild(item);

            const remove = () => {
                item.style.transition = 'opacity 0.18s ease, transform 0.18s ease';
                item.style.opacity = '0';
                item.style.transform = 'translateY(6px)';
                setTimeout(() => item.remove(), 190);
            };
            item.onclick = remove;
            setTimeout(remove, Math.max(1200, Number(durationMs) || 2800));
        };
        if (document.body) show();
        else document.addEventListener('DOMContentLoaded', show, { once: true });
    };
    window.showToast = window.uiToast;

    // 万一素の window.alert が呼ばれてもブラウザ標準ダイアログではなくモーダルで表示
    window.alert = function(msg) {
        return window.uiAlert(String(msg ?? ''), 'お知らせ');
    };
})();
