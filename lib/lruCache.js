// 拡張ROM 向けローカル LRU ホットキャッシュ管理モジュール
const fs = require('fs');
const path = require('path');

class RemoteLruCache {
    constructor(cacheRoot, getMaxBytesFn) {
        this.cacheRoot = cacheRoot;
        this.getMaxBytesFn = getMaxBytesFn;
        this.evicting = false;
        this.hits = 0;
        this.misses = 0;
        try { fs.mkdirSync(this.cacheRoot, { recursive: true }); } catch (e) {}
    }

    getPath(videoId, relPath) {
        const cleanVid = path.basename(String(videoId || ''));
        const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\.\./g, '');
        if (!cleanVid || !cleanRel) return null;
        return path.join(this.cacheRoot, cleanVid, cleanRel);
    }

    getCachedFile(videoId, relPath) {
        const p = this.getPath(videoId, relPath);
        if (!p || !fs.existsSync(p)) {
            this.misses++;
            return null;
        }
        try {
            const st = fs.statSync(p);
            if (!st.isFile() || st.size === 0) return null;
            const now = new Date();
            fs.utimes(p, now, now, () => {});
            this.hits++;
            return p;
        } catch (e) {
            return null;
        }
    }

    putBuffer(videoId, relPath, buf) {
        if (!buf || !Buffer.isBuffer(buf) || buf.length === 0) return;
        const maxBytes = this.getMaxBytesFn();
        if (maxBytes <= 0 || buf.length > maxBytes / 4) return;
        const p = this.getPath(videoId, relPath);
        if (!p) return;
        try {
            fs.mkdirSync(path.dirname(p), { recursive: true });
            const tmp = `${p}.tmp_${Date.now()}`;
            fs.writeFileSync(tmp, buf);
            fs.renameSync(tmp, p);
            this.scheduleEvict();
        } catch (e) {}
    }

    deleteVideo(videoId) {
        const cleanVid = path.basename(String(videoId || ''));
        if (!cleanVid) return;
        try { fs.rmSync(path.join(this.cacheRoot, cleanVid), { recursive: true, force: true }); } catch (e) {}
    }

    getStats() {
        let totalBytes = 0;
        let fileCount = 0;
        const walk = (dir) => {
            if (!fs.existsSync(dir)) return;
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, ent.name);
                if (ent.isDirectory()) walk(full);
                else if (ent.isFile() && !ent.name.includes('.tmp_')) {
                    try {
                        totalBytes += fs.statSync(full).size;
                        fileCount++;
                    } catch (e) {}
                }
            }
        };
        walk(this.cacheRoot);
        return {
            totalBytes,
            maxBytes: this.getMaxBytesFn(),
            fileCount,
            hits: this.hits,
            misses: this.misses
        };
    }

    scheduleEvict() {
        if (this.evicting) return;
        this.evicting = true;
        setTimeout(() => {
            try {
                const maxBytes = this.getMaxBytesFn();
                const files = [];
                let total = 0;
                const walk = (dir) => {
                    if (!fs.existsSync(dir)) return;
                    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                        const full = path.join(dir, ent.name);
                        if (ent.isDirectory()) walk(full);
                        else if (ent.isFile()) {
                            try {
                                const st = fs.statSync(full);
                                total += st.size;
                                files.push({ full, size: st.size, mtimeMs: st.mtimeMs });
                            } catch (e) {}
                        }
                    }
                };
                walk(this.cacheRoot);
                if (total > maxBytes) {
                    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
                    const target = Math.floor(maxBytes * 0.85);
                    for (const f of files) {
                        if (total <= target) break;
                        try {
                            fs.unlinkSync(f.full);
                            total -= f.size;
                        } catch (e) {}
                    }
                }
            } catch (e) {} finally {
                this.evicting = false;
            }
        }, 1500);
    }
}

module.exports = { RemoteLruCache };
