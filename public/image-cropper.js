/**
 * StreamCast Unified Web Image Cropper & Compressor
 * Supports touch gestures, aspect ratio presets, rotate/flip, and client-side JPEG compression
 */
(function() {
    // 依存 CSS & JS の動的読み込み
    function ensureCropperLoaded() {
        return new Promise((resolve, reject) => {
            if (window.Cropper) return resolve();

            // CSS
            if (!document.getElementById('cropper-css')) {
                const link = document.createElement('link');
                link.id = 'cropper-css';
                link.rel = 'stylesheet';
                link.href = '/video/libs/cropper/cropper.min.css';
                document.head.appendChild(link);
            }

            // JS
            if (!document.getElementById('cropper-js')) {
                const script = document.createElement('script');
                script.id = 'cropper-js';
                script.src = '/video/libs/cropper/cropper.min.js';
                script.onload = () => resolve();
                script.onerror = () => reject(new Error('Cropper.js の読み込みに失敗しました'));
                document.head.appendChild(script);
            } else {
                const script = document.getElementById('cropper-js');
                script.addEventListener('load', () => resolve());
            }
        });
    }

    let activeCropper = null;
    let currentOptions = null;
    let modalEl = null;

    function formatBytes(bytes) {
        if (!bytes || bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }

    function createModalDOM() {
        if (modalEl) return;

        modalEl = document.createElement('div');
        modalEl.id = 'image-cropper-modal';
        modalEl.className = 'fixed inset-0 z-[9999] hidden flex items-center justify-center p-3 sm:p-6 bg-black/80 backdrop-blur-sm transition-opacity duration-200';
        modalEl.innerHTML = `
            <div class="bg-[#171a22] border border-white/12 rounded-xl max-w-2xl w-full max-h-[92vh] flex flex-col shadow-2xl overflow-hidden text-white text-xs">
                <!-- ヘッダー -->
                <div class="px-5 py-3.5 border-b border-white/10 flex items-center justify-between flex-shrink-0 bg-[#12151c]">
                    <div class="flex items-center gap-2.5">
                        <span class="w-7 h-7 rounded-lg bg-[#0ea5e9]/15 text-[#38bdf8] flex items-center justify-center text-sm font-bold">
                            <i class="fas fa-crop-alt"></i>
                        </span>
                        <div>
                            <h3 id="cropper-title" class="font-bold text-sm text-white">画像の切り抜き</h3>
                            <p id="cropper-subtitle" class="text-[11px] text-gray-400">位置とサイズを調整してください</p>
                        </div>
                    </div>
                    <button type="button" onclick="window.closeImageCropper()" class="w-7 h-7 rounded-md bg-white/5 hover:bg-white/15 text-gray-400 hover:text-white flex items-center justify-center text-sm transition-colors">
                        <i class="fas fa-times"></i>
                    </button>
                </div>

                <!-- トリミングエリア -->
                <div class="flex-1 min-h-[260px] max-h-[50vh] sm:max-h-[56vh] bg-black/90 relative overflow-hidden flex items-center justify-center p-2">
                    <img id="cropper-image" src="" class="max-w-full max-h-full block" alt="プレビュー">
                </div>

                <!-- コントロールバー -->
                <div class="px-5 py-3 border-t border-white/10 bg-[#12151c] flex flex-col gap-3 flex-shrink-0">
                    <!-- アスペクト比 & 操作ボタン -->
                    <div class="flex flex-wrap items-center justify-between gap-2.5">
                        <!-- アスペクト比プリセット -->
                        <div class="flex items-center gap-1.5 flex-wrap" id="cropper-ratio-group">
                            <span class="text-[10px] text-gray-400 font-bold mr-1">比率:</span>
                            <button type="button" data-ratio="1.7777777778" class="ratio-btn px-2.5 py-1 rounded-lg font-bold text-[11px] bg-white/10 hover:bg-white/20 transition-colors">16:9</button>
                            <button type="button" data-ratio="1" class="ratio-btn px-2.5 py-1 rounded-lg font-bold text-[11px] bg-white/10 hover:bg-white/20 transition-colors">1:1</button>
                            <button type="button" data-ratio="3" class="ratio-btn px-2.5 py-1 rounded-lg font-bold text-[11px] bg-white/10 hover:bg-white/20 transition-colors">3:1 (バナー)</button>
                            <button type="button" data-ratio="NaN" class="ratio-btn px-2.5 py-1 rounded-lg font-bold text-[11px] bg-white/10 hover:bg-white/20 transition-colors">自由</button>
                        </div>

                        <!-- 回転・反転 -->
                        <div class="flex items-center gap-1">
                            <button type="button" onclick="window.cropperRotate(-90)" class="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/15 text-gray-300 hover:text-white flex items-center justify-center text-xs transition-colors" title="左に90度回転">
                                <i class="fas fa-undo"></i>
                            </button>
                            <button type="button" onclick="window.cropperRotate(90)" class="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/15 text-gray-300 hover:text-white flex items-center justify-center text-xs transition-colors" title="右に90度回転">
                                <i class="fas fa-redo"></i>
                            </button>
                            <button type="button" onclick="window.cropperFlipX()" class="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/15 text-gray-300 hover:text-white flex items-center justify-center text-xs transition-colors" title="左右反転">
                                <i class="fas fa-arrows-alt-h"></i>
                            </button>
                            <button type="button" onclick="window.cropperReset()" class="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/15 text-gray-300 hover:text-white flex items-center justify-center text-xs transition-colors" title="リセット">
                                <i class="fas fa-sync-alt"></i>
                            </button>
                        </div>
                    </div>

                    <!-- 最適化情報 & フッターボタン -->
                    <div class="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2 border-t border-white/5">
                        <div class="flex items-center gap-2 text-[11px] text-gray-400 w-full sm:w-auto">
                            <i class="fas fa-compress-alt text-[#00a8e1]"></i>
                            <span id="cropper-compress-info">画像サイズを自動最適化します</span>
                        </div>
                        <div class="flex items-center gap-2.5 w-full sm:w-auto justify-end">
                            <button type="button" onclick="window.closeImageCropper()" class="px-4 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-gray-300 font-semibold transition-colors">
                                キャンセル
                            </button>
                            <button type="button" id="cropper-apply-btn" onclick="window.applyImageCrop()" class="px-5 py-1.5 rounded-lg bg-[#0ea5e9] hover:bg-[#0284c7] text-white font-semibold transition-colors flex items-center gap-1.5">
                                <i class="fas fa-check"></i>
                                <span>保存</span>
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(modalEl);

        // 比率ボタンクリックイベント
        modalEl.querySelectorAll('.ratio-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                modalEl.querySelectorAll('.ratio-btn').forEach(b => {
                    b.classList.remove('bg-[#00a8e1]', 'text-white');
                    b.classList.add('bg-white/10', 'text-gray-300');
                });
                btn.classList.remove('bg-white/10', 'text-gray-300');
                btn.classList.add('bg-[#00a8e1]', 'text-white');

                const r = parseFloat(btn.getAttribute('data-ratio'));
                if (activeCropper) {
                    activeCropper.setAspectRatio(isNaN(r) ? NaN : r);
                }
            });
        });
    }

    /**
     * トリミングモーダルを開く
     * @param {Object} opts
     * @param {File|Blob|string} opts.file - 画像ファイルまたはURL
     * @param {number} [opts.aspectRatio=16/9] - 初期アスペクト比
     * @param {string} [opts.title='画像のトリミング & 最適化'] - タイトル
     * @param {number} [opts.maxWidth=1920] - 出力最大幅
     * @param {number} [opts.maxHeight=1080] - 出力最大高さ
     * @param {number} [opts.quality=0.85] - JPEG圧縮品質 (0.0 - 1.0)
     * @param {Function} opts.onCrop - 完了時コールバック function(blob, dataUrl)
     */
    window.openImageCropper = async function(opts) {
        currentOptions = Object.assign({
            aspectRatio: 16 / 9,
            title: '画像のトリミング & 最適化',
            maxWidth: 1920,
            maxHeight: 1080,
            quality: 0.85,
            onCrop: () => {}
        }, opts);

        await ensureCropperLoaded();
        createModalDOM();

        document.getElementById('cropper-title').textContent = currentOptions.title;
        const imgEl = document.getElementById('cropper-image');
        const compressInfo = document.getElementById('cropper-compress-info');

        let rawFileSize = null;
        if (opts.file instanceof Blob) {
            rawFileSize = opts.file.size;
        }

        let imageUrl = '';
        if (typeof opts.file === 'string') {
            imageUrl = opts.file;
        } else if (opts.file instanceof Blob) {
            imageUrl = URL.createObjectURL(opts.file);
        } else {
            (window.uiAlert || alert)('有効な画像ファイルを選択してください。');
            return;
        }

        // 比率ボタンスタイル初期化
        modalEl.querySelectorAll('.ratio-btn').forEach(btn => {
            const r = parseFloat(btn.getAttribute('data-ratio'));
            const isMatch = Math.abs(r - currentOptions.aspectRatio) < 0.05 || (isNaN(r) && isNaN(currentOptions.aspectRatio));
            if (isMatch) {
                btn.classList.remove('bg-white/10', 'text-gray-300');
                btn.classList.add('bg-[#00a8e1]', 'text-white');
            } else {
                btn.classList.remove('bg-[#00a8e1]', 'text-white');
                btn.classList.add('bg-white/10', 'text-gray-300');
            }
        });

        if (rawFileSize) {
            compressInfo.innerHTML = `元サイズ: <strong>${formatBytes(rawFileSize)}</strong>（保存時に自動圧縮）`;
        } else {
            compressInfo.textContent = '保存時にJPEG圧縮してアップロードします';
        }

        // モーダル表示
        modalEl.classList.remove('hidden');

        // Cropper初期化
        if (activeCropper) {
            activeCropper.destroy();
            activeCropper = null;
        }

        imgEl.onload = () => {
            activeCropper = new Cropper(imgEl, {
                aspectRatio: currentOptions.aspectRatio,
                viewMode: 1,
                autoCropArea: 0.95,
                responsive: true,
                restore: true,
                checkCrossOrigin: false,
                background: false,
                rotatable: true,
                scalable: true,
                zoomable: true
            });
        };
        imgEl.src = imageUrl;
    };

    window.closeImageCropper = function() {
        if (!modalEl) return;
        modalEl.classList.add('hidden');
        if (activeCropper) {
            activeCropper.destroy();
            activeCropper = null;
        }
        const imgEl = document.getElementById('cropper-image');
        if (imgEl) imgEl.src = '';
    };

    window.cropperRotate = function(degree) {
        if (activeCropper) activeCropper.rotate(degree);
    };

    let isFlippedX = false;
    window.cropperFlipX = function() {
        if (!activeCropper) return;
        isFlippedX = !isFlippedX;
        activeCropper.scaleX(isFlippedX ? -1 : 1);
    };

    window.cropperReset = function() {
        if (!activeCropper) return;
        activeCropper.reset();
        isFlippedX = false;
    };

    window.applyImageCrop = function() {
        if (!activeCropper || !currentOptions) return;

        const applyBtn = document.getElementById('cropper-apply-btn');
        const origText = applyBtn.innerHTML;
        applyBtn.disabled = true;
        applyBtn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i> 圧縮中...';

        try {
            const canvas = activeCropper.getCroppedCanvas({
                maxWidth: currentOptions.maxWidth || 1920,
                maxHeight: currentOptions.maxHeight || 1080,
                imageSmoothingEnabled: true,
                imageSmoothingQuality: 'high'
            });

            if (!canvas) {
                (window.uiAlert || alert)('画像の切り抜きに失敗しました。');
                applyBtn.disabled = false;
                applyBtn.innerHTML = origText;
                return;
            }

            const quality = typeof currentOptions.quality === 'number' ? currentOptions.quality : 0.85;

            canvas.toBlob((blob) => {
                applyBtn.disabled = false;
                applyBtn.innerHTML = origText;

                if (!blob) {
                    (window.uiAlert || alert)('画像の保存準備に失敗しました。');
                    return;
                }

                // File風プロパティ付与
                blob.name = 'cropped_image.jpg';
                const dataUrl = canvas.toDataURL('image/jpeg', quality);

                // コールバック呼び出し
                if (typeof currentOptions.onCrop === 'function') {
                    currentOptions.onCrop(blob, dataUrl);
                }

                window.closeImageCropper();
            }, 'image/jpeg', quality);

        } catch(e) {
            console.error('Crop error:', e);
            (window.uiAlert || alert)('処理中にエラーが発生しました: ' + e.message);
            applyBtn.disabled = false;
            applyBtn.innerHTML = origText;
        }
    };
})();
