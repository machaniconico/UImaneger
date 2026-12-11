# UImaneger Desktop Shell (Tauri 2)

UImaneger 本体をデスクトップアプリとして起動するための Tauri 2 シェルです。

## 設計方針

- ルートの `npm run build` で生成された `dist/` と Hono API を、既存の同一 Origin 構成（`127.0.0.1:<port>`）のままローカル子プロセスで起動します。
- WebView は `http://127.0.0.1:<port>/` を直接表示するため、既存の `Host` / `Origin` / `frame-ancestors` セキュリティ保護を一切緩和しません。
- ウィンドウ終了時にローカルサーバ子プロセスを自動終了します。

## 起動方法

```bash
# 1. ルートで UI をビルド
npm run build

# 2. Tauri デスクトップシェルを起動 (プロジェクトルートから)
UIM_DESKTOP_ROOT="$(pwd)" cargo run --manifest-path desktop/src-tauri/Cargo.toml
```

> Linux 環境でビルドする場合は、Tauri 2 の前提ライブラリ（`libwebkit2gtk-4.1-dev`、`libgtk-3-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev` 等）が必要です。
