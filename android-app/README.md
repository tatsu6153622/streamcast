# StreamCast Android App (スマホ・タブレット・Android TV 対応)

単一の APK で **スマートフォン・タブレット・Android TV** すべてに対応する StreamCast ネイティブアプリです。

## 主な機能
- **スマホ・タブレット**:
  - ウェブ版の全機能（ホーム・ショート・検索・プレイリスト・ライブ・アップロード・Studio管理・TVリモコン等）に完全対応
  - **タブレット自動最適化**: 600dp以上の画面ではサイドレールナビゲーションを表示
  - **スマホ・タブレット限定 オフライン保存＆オフライン再生**: 動画(.mp4)＋音声(`audio.m4a`)＋字幕(.vtt)＋サムネイルを端末内に保存し、機内モードでも Media3 ExoPlayer で再生可能
  - **音声ファイル (`audio.m4a`) 専用バックグラウンド再生**: 映像デコードを停止し、`audio.m4a` のみを Media3 `MediaSessionService` で省電力・低通信量再生（通知コントロール・Bluetooth操作対応）
  - **モバイルデータ通信時の最大画質制限**: Wi-Fi / モバイル通信をリアルタイム検知し、モバイルデータ通信時のみ最大 360p / 480p / 720p 等に自動制限可能
- **Android TV (Leanback)**:
  - 投稿・管理画面・オフライン保存などの不要機能を非表示にし、リモコン十字キー（D-pad）操作に完全特化
  - QRコードログイン・6桁PIN発行（スマホの `/video/remote.html` からリアルタイム操作＆キャスト可能）
  - Media3 ネイティブ HLS プレイヤー（OP/EDスキップ・字幕・十字キーシーク対応）

## ビルド方法 (Android Studio)
1. Android Studio で `android-app` フォルダを開く
2. Gradle Sync 完了後、`Build > Build Bundle(s) / APK(s) > Build APK(s)` を実行
3. 生成された `app/build/outputs/apk/debug/app-debug.apk` をスマホ・タブレット・Android TV へインストール

## サーバーURL変更
デフォルトは `https://marumaru.tailbef534.ts.net` です。アプリ内の「アプリ設定」からいつでも変更できます。
