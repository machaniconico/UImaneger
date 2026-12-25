# UImaneger Desktop Shell (Tauri 2)

Tauri はローカルサーバを子プロセスとして起動し、WebView で `http://127.0.0.1:<port>/` を開きます。UI と Hono API は同一 Origin で配信し、既存の Host、Origin、frame-ancestors、CSP の保護を維持します。

## ビルドと検証

リポジトリのルートで、Node.js、npm、Rust と Tauri 2 のビルド環境を用意して実行します。Linux では `libwebkit2gtk-4.1-dev`、`libgtk-3-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev` 等が必要です。

```bash
npm ci
npm run build
npm run build:server
npm run desktop:check
npm run desktop:test
```

- `build` は UI を `dist/` に、`build:server` はサーバとプレビュー用アセットを `dist-server/` に生成します。配布時は両ディレクトリを同じルートに置き、内部の階層を維持してください。実行環境には Node.js が必要です。
- `desktop:check` は Cargo のコンパイルチェック、`desktop:test` は Rust のユニットテストを実行します。空きポートのテストにはループバックへの bind 権限が必要です。

## 起動方法

```bash
UIM_DESKTOP_ROOT="$(pwd)" cargo run --manifest-path desktop/src-tauri/Cargo.toml
```

サーバの作業ディレクトリは `UIM_DESKTOP_ROOT`（既定は現在のディレクトリ）です。シェルは次の順で起動コマンドを選びます。サーバのソースを変更したら、優先されるバンドルも `npm run build:server` で更新してください。

1. 配布版があれば `node dist-server/index.mjs --production`
2. tsx とソースが揃っていれば `node node_modules/tsx/dist/cli.mjs server/index.ts --production`
3. それ以外は `npm run start -- --production`（Windows は `npm.cmd`）

既定では空きポートを選びます。`UIM_SERVER_PORT` で固定もできます。起動失敗、子プロセスの早期終了、または 15 秒以内に `/health` が HTTP 200 を返さない場合は、ポート番号、理由、対処方法をエラーページに表示します。

## 終了処理

メインウィンドウを閉じたときや起動確認に失敗したときに、シェルが子プロセスを回収します。Unix では、起動確認中を含め、シェルが SIGINT、SIGTERM、SIGHUP のいずれかを受けたときも同じ終了処理を行います。サーバのプロセスグループに SIGTERM を送り、最大 8 秒待ってから残っているプロセスを強制終了します。Node.js を直接起動することで、配布版ではサーバの `gracefulExit` に終了シグナルが届きます。Windows では `taskkill /PID <pid> /T /F` で子孫を含めて強制終了します。
