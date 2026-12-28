# StreamCast Android TV & Android モバイルアプリ API 連携仕様

ベースURL: `https://marumaru.tailbef534.ts.net`（WebSocket: `wss://marumaru.tailbef534.ts.net/video/ws`）

---

## 1. 認証（通常ログイン & Android TV QRログイン）

### 1-A. モバイル向け通常ログイン
- `POST /video/api/login` `{ "username": "...", "password": "...", "totp": "123456" }`
  - レスポンスに `token` (JWT) が返ります。以降すべてのリクエストで `Authorization: Bearer <token>` を送信してください（モバイルアプリは Cookie 不要で動作します）。
- 起動時ブートストラップ: `GET /video/api/app/bootstrap`
  - ユーザー情報・プロフィール一覧・サーバー設定・字幕設定（`bottomOffsetPct` 含む）を一括返却。

### 1-B. Android TV 向け QR / 8桁コードログイン
1. **TV側**: `POST /video/api/app/auth/tv-code`（未認証可）
   - リクエスト: `{ "deviceId": "tv_unique_id", "deviceName": "リビングのAndroid TV", "deviceType": "android_tv" }`
   - レスポンス: `{ "deviceCode": "...", "userCode": "ABCD-1234", "verificationUrl": "https://.../video/tv-activate.html?code=ABCD-1234", "qrPayload": "...", "expiresInSec": 600, "pollIntervalSec": 3 }`
   - TV画面に `qrPayload` のQRコードと `userCode` を表示します。
2. **スマホ側**: QRスキャンでWebページ `/video/tv-activate.html` を開くか、スマホアプリ内で以下を呼び出し：
   - 確認: `GET /video/api/app/auth/tv-code/info?code=ABCD-1234` (Bearer認証)
   - 承認: `POST /video/api/app/auth/tv-code/approve` `{ "code": "ABCD-1234", "profileId": 1 }` (Bearer認証)
3. **TV側**: `GET /video/api/app/auth/tv-code/poll?deviceCode=...` を3秒間隔でポーリング
   - 承認されると `{ "status": "approved", "token": "<JWT>", "user": {...}, "profiles": [...], "activeProfileId": 1, "device": { "pairingPin": "123456" } }` を1度だけ返却。

---

## 2. Android TV ホーム & シリーズAPI

- **TVホーム行一括取得**: `GET /video/api/app/tv/home`
  - ヘッダ: `Authorization: Bearer <jwt>`, 任意 `X-Profile-Id: <id>`
  - 返却: `featured`, `continueWatching` (`progressSec`, `progressRatio` 付き), `watchlist`, `liveStreams`, `series`, `recent`, `categoryRows`
- **シリーズ詳細（シーズン・全話進捗付き）**: `GET /video/api/app/playlists/:id/details`

---

## 3. ExoPlayer / Media3 再生バンドル（StreamGuard ネイティブ対応）

1. **再生前バンドル取得**:
   - `POST /video/api/app/videos/:id/playback-bundle`
   - リクエストボディ: `{ "deviceId": "tv_01", "listId": "pl_...", "pwd": "任意" }`
   - レスポンス:
     - `video`: メタデータ
     - `resumePositionSec`: 前回の再生秒数
     - `playback.hlsMasterUrl`: HLSマニフェストURL（`?st=...` 含む）
     - `playback.audioOnlyUrl`: 音楽モード用 `.m4a` URL
     - `playback.seekSpriteVttUrl`: シークバーサムネイル VTT URL
     - `playback.headers`: `{ "X-SC-Stream-Key": "...", "X-SC-Nonce": "...", "X-SC-Device-Id": "..." }`
     - `subtitles`: `.vtt` URL配列（同じ `playback.headers` を渡すだけで取得可能）
     - `chapters`: OP/ED/チャプター配列（`start_sec`, `end_sec`, `kind`）
     - `subtitleStyle`: 同期済み字幕スタイル（自由高さ `bottomOffsetPct`: 1〜88）
     - `nextEpisode`: 次の動画

2. **Media3 / ExoPlayer Kotlin 設定例**:
```kotlin
val headers = bundle.playback.headers // X-SC-Stream-Key, X-SC-Nonce, X-SC-Device-Id
val httpFactory = DefaultHttpDataSource.Factory()
    .setUserAgent("StreamCast-Android/1.0")
    .setDefaultRequestProperties(headers)

val mediaItemBuilder = MediaItem.Builder()
    .setUri(bundle.playback.hlsMasterUrl)
    .setMimeType(MimeTypes.APPLICATION_M3U8)

val subConfigs = bundle.subtitles.map { sub ->
    MediaItem.SubtitleConfiguration.Builder(Uri.parse(sub.url))
        .setMimeType(MimeTypes.TEXT_VTT)
        .setLanguage(sub.lang)
        .setLabel(sub.label)
        .setSelectionFlags(C.SELECTION_FLAG_DEFAULT)
        .build()
}
mediaItemBuilder.setSubtitleConfigurations(subConfigs)

val player = ExoPlayer.Builder(context)
    .setMediaSourceFactory(DefaultMediaSourceFactory(httpFactory))
    .build()
player.setMediaItem(mediaItemBuilder.build())
if (bundle.resumePositionSec > 5) {
    player.seekTo((bundle.resumePositionSec * 1000).toLong())
}
player.prepare()
player.play()
```

3. **再生位置ハートビート（10秒ごと / 一時停止時）**:
   - `POST /video/api/app/videos/:id/heartbeat` `{ "position": 124.5, "duration": 1400 }`

---

## 4. スマホ ↔ Android TV リアルタイム連携（キャスト・リモコン・引き継ぎ）

WebSocket接続先: `wss://marumaru.tailbef534.ts.net/video/ws`  
（接続ヘッダ `Authorization: Bearer <jwt>`、またはメッセージ内 `token` で認証）

### TV側 WebSocket メッセージ
- 登録: `{ "type": "device_register", "deviceId": "tv_living", "name": "リビングTV", "deviceType": "android_tv", "platform": "android", "issuePairingPin": true }`
  - 返却: `{ "type": "device_registered", "device": { ..., "pairingPin": "482910" } }`
- 状態送信（再生中1.5秒ごと・操作時即時）:
  `{ "type": "device_state", "deviceId": "tv_living", "state": { "videoId": "...", "title": "...", "playing": true, "currentTime": 42.5, "duration": 1400, "playbackRate": 1.0, "volume": 1.0, "muted": false, "subtitleEnabled": true, "screen": "player" } }`
- 受信イベント: `{ "type": "tv_command", "action": "...", "value": ..., "payload": ... }`
  - `cast_play`: `payload.videoId`, `payload.startSec`, `payload.listId`, `payload.subtitleLang` で即再生
  - `queue_sync`: `queue` 更新
  - `play` / `pause` / `toggle_play` / `seek` (`value` 秒) / `seek_delta` (`+10`, `-10`) / `next` / `prev`
  - `skip_op` / `set_rate` / `set_volume` (`0.0〜1.0`) / `toggle_mute` / `toggle_subtitle` / `set_subtitle`
  - `dpad`: `value` = `"up" | "down" | "left" | "right" | "select" | "back" | "home" | "menu"`
  - `text_input`: `value` = `"検索文字列"`

### スマホ側 REST & WebSocket API
- デバイス一覧取得: `GET /video/api/app/devices`
- 6桁PINでゲスト/別端末接続: `POST /video/api/app/tv/pair` `{ "pin": "482910" }` -> `remoteToken` 取得
- テレビで再生（現在位置引き継ぎキャスト）: `POST /video/api/app/tv/:deviceId/cast` `{ "videoId": "...", "startSec": 120, "listId": "...", "queue": [...] }`
- テレビキュー操作: `POST /video/api/app/tv/:deviceId/queue` `{ "mode": "append" | "play_next" | "remove" | "clear", "videoId": "..." }`
- TV状態取得（スマホへ続きを引き継ぐ Handoff）: `GET /video/api/app/devices/:deviceId/state`
- リモコン操作（RESTまたはWS `tv_command`）: `POST /video/api/app/tv/:deviceId/command` `{ "action": "dpad", "value": "select" }`
- Webコンパニオン画面: `/video/remote.html`（リモコン） / `/video/tv-activate.html`（QR認証）
