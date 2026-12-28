import SwiftUI
import AVKit
import AVFoundation

struct SCVideoCard: Identifiable, Decodable {
    let id: String
    let title: String
    let description: String?
    let uploaderName: String?
    let duration: Double?
    let thumbnailUrl: String?
    let progressSec: Double?
    let progressRatio: Double?
    let watched: Bool?
}

struct SCTvHomeResponse: Decodable {
    let featured: [SCVideoCard]?
    let continueWatching: [SCVideoCard]?
    let watchHistory: [SCVideoCard]?
    let watchlist: [SCVideoCard]?
    let recent: [SCVideoCard]?
}

struct SCPlaybackBundle: Decodable {
    struct Playback: Decodable {
        let hlsMasterUrl: String
        let audioOnlyUrl: String?
        let headers: [String: String]?
    }
    let playback: Playback?
    let resumePositionSec: Double?
}

final class StreamCastStore: ObservableObject {
    @Published var serverUrl: String = UserDefaults.standard.string(forKey: "sc_server") ?? "https://marumaru.tailbef534.ts.net"
    @Published var token: String = UserDefaults.standard.string(forKey: "sc_token") ?? ""
    @Published var home: SCTvHomeResponse?
    @Published var statusMsg: String = ""

    init() {
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)
    }

    func makeRequest(_ path: String, method: String = "GET", body: [String: Any]? = nil) -> URLRequest? {
        guard let url = URL(string: "\(serverUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/video\(path)") else { return nil }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("native_app", forHTTPHeaderField: "X-SC-Client")
        req.setValue("StreamCastiPad/1.0.0", forHTTPHeaderField: "User-Agent")
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            req.setValue("sc_auth=\(token)", forHTTPHeaderField: "Cookie")
        }
        if let body = body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        return req
    }

    @MainActor
    func loadHome() async {
        guard let req = makeRequest("/api/app/tv/home") else { return }
        if let (data, _) = try? await URLSession.shared.data(for: req),
           let decoded = try? JSONDecoder().decode(SCTvHomeResponse.self, from: data) {
            self.home = decoded
        }
    }

    @MainActor
    func fetchPlaybackBundle(videoId: String) async -> SCPlaybackBundle? {
        guard let req = makeRequest("/api/app/videos/\(videoId)/playback-bundle", method: "POST", body: ["deviceId": "ipad_native"]) else { return nil }
        guard let (data, _) = try? await URLSession.shared.data(for: req) else { return nil }
        return try? JSONDecoder().decode(SCPlaybackBundle.self, from: data)
    }

    @MainActor
    func importFromUrl(url: String, batch: Bool, quality: String, title: String) async -> String {
        let ep = batch ? "/api/yt-download-batch" : "/api/yt-download"
        var body: [String: Any] = ["url": url, "quality": quality, "visibility": "public", "category": "movie", "rating": "G"]
        if !title.isEmpty {
            body["title"] = title
            if batch { body["playlist_title"] = title }
        }
        if batch { body["download_mode"] = "batch"; body["batch"] = true }
        guard let req = makeRequest(ep, method: "POST", body: body),
              let (data, resp) = try? await URLSession.shared.data(for: req),
              let http = resp as? HTTPURLResponse else { return "通信エラー" }
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        if (200..<300).contains(http.statusCode) {
            return (json?["message"] as? String) ?? "URLからの取り込みを開始しました"
        }
        return (json?["error"] as? String) ?? "失敗 (HTTP \(http.statusCode))"
    }
}

@main
struct StreamCastiPadApp: App {
    @StateObject private var store = StreamCastStore()
    var body: some Scene {
        WindowGroup {
            IPadRootView().environmentObject(store).preferredColorScheme(.dark)
        }
    }
}

struct IPadRootView: View {
    @EnvironmentObject var store: StreamCastStore
    @State private var selection: String? = "home"
    @State private var activeVideo: SCVideoCard?

    var body: some View {
        NavigationSplitView {
            List(selection: $selection) {
                Label("ホーム", systemImage: "house.fill").tag("home")
                Label("履歴・マイリスト", systemImage: "clock.fill").tag("history")
                Label("URLから動画追加", systemImage: "link.badge.plus").tag("url")
            }
            .navigationTitle("StreamCast")
        } detail: {
            Group {
                if selection == "url" {
                    IPadUrlImportView()
                } else {
                    IPadGridView(tab: selection ?? "home") { v in activeVideo = v }
                }
            }
            .background(Color(red: 0.03, green: 0.04, blue: 0.07))
        }
        .task { await store.loadHome() }
        .fullScreenCover(item: $activeVideo) { v in
            IPadPlayerView(video: v)
        }
    }
}

struct IPadGridView: View {
    @EnvironmentObject var store: StreamCastStore
    let tab: String
    let onSelect: (SCVideoCard) -> Void
    private let cols = [GridItem(.adaptive(minimum: 220), spacing: 16)]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if tab == "home" {
                    section("続けて観る", store.home?.continueWatching ?? [])
                    section("注目タイトル", store.home?.featured ?? [])
                    section("新着動画", store.home?.recent ?? [])
                } else {
                    section("続けて観る", store.home?.continueWatching ?? [])
                    section("視聴履歴", store.home?.watchHistory ?? [])
                    section("マイリスト", store.home?.watchlist ?? [])
                }
            }
            .padding(20)
        }
        .navigationTitle(tab == "home" ? "ホーム" : "履歴・マイリスト")
        .refreshable { await store.loadHome() }
    }

    @ViewBuilder
    private func section(_ title: String, _ items: [SCVideoCard]) -> some View {
        if !items.isEmpty {
            Text(title).font(.title3.bold()).foregroundColor(.white)
            LazyVGrid(columns: cols, spacing: 16) {
                ForEach(items) { v in
                    Button { onSelect(v) } label: {
                        VStack(alignment: .leading, spacing: 6) {
                            ZStack(alignment: .bottomLeading) {
                                AsyncImage(url: URL(string: v.thumbnailUrl ?? "")) { img in
                                    img.resizable().scaledToFill()
                                } placeholder: { Color.black.opacity(0.6) }
                                .frame(height: 130).clipped()
                                if let ratio = v.progressRatio, ratio > 0.02 {
                                    ProgressView(value: min(1.0, ratio)).tint(.cyan)
                                }
                            }
                            .cornerRadius(10)
                            Text(v.title).font(.subheadline.bold()).foregroundColor(.white).lineLimit(2)
                            Text(v.uploaderName ?? "StreamCast").font(.caption).foregroundColor(.secondary).lineLimit(1)
                        }
                        .padding(8).background(Color(white: 0.1)).cornerRadius(14)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

struct IPadUrlImportView: View {
    @EnvironmentObject var store: StreamCastStore
    @State private var url = ""
    @State private var title = ""
    @State private var quality = "1080"
    @State private var batch = false
    @State private var msg = ""

    var body: some View {
        Form {
            Section("Web動画・プレイリスト URL") {
                TextField("https://www.youtube.com/watch?v=...", text: $url).keyboardType(.URL)
                Toggle("プレイリスト・チャンネル一括取得", isOn: $batch)
                TextField("タイトル / シリーズ名 (任意)", text: $title)
                Picker("最大画質", selection: $quality) {
                    Text("1080p").tag("1080"); Text("最高画質").tag("2160"); Text("720p").tag("720"); Text("480p").tag("480")
                }
                Button("URLから取り込み開始") {
                    Task { msg = await store.importFromUrl(url: url, batch: batch, quality: quality, title: title) }
                }
                if !msg.isEmpty { Text(msg).foregroundColor(.cyan) }
            }
        }
        .navigationTitle("URLから動画追加")
    }
}

struct IPadPlayerView: View {
    @EnvironmentObject var store: StreamCastStore
    @Environment(\.dismiss) private var dismiss
    let video: SCVideoCard
    @State private var player: AVPlayer?

    var body: some View {
        ZStack(alignment: .topLeading) {
            if let player = player {
                VideoPlayer(player: player).ignoresSafeArea()
            } else {
                ProgressView("読み込み中...").frame(maxWidth: .infinity, maxHeight: .infinity).background(Color.black)
            }
            Button("閉じる") { player?.pause(); dismiss() }
                .padding(.horizontal, 14).padding(.vertical, 8)
                .background(.ultraThinMaterial).cornerRadius(10).padding(20)
        }
        .task {
            if let b = await store.fetchPlaybackBundle(videoId: video.id),
               let urlStr = b.playback?.hlsMasterUrl, let url = URL(string: urlStr) {
                var headers = b.playback?.headers ?? [:]
                headers["X-SC-Client"] = "native_app"
                let asset = AVURLAsset(url: url, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
                let item = AVPlayerItem(asset: asset)
                let av = AVPlayer(playerItem: item)
                if let pos = b.resumePositionSec, pos > 3 {
                    await av.seek(to: CMTime(seconds: pos, preferredTimescale: 600))
                }
                self.player = av
                av.play()
            }
        }
    }
}
