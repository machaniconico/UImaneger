# 変更履歴

UImaneger の主な変更を記録します。形式は [Keep a Changelog](https://keepachangelog.com/ja/1.1.0/) に準拠します。

## [Unreleased]

### 追加

- Web プレビューにリッチ・スマホ端末シミュレーター（iPhone 16 / Pro Max / SE、Pixel 9、Galaxy S24、iPad mini の実機プリセット、チタニウム調ベゼル・Dynamic Island/パンチホール・ステータスバー・Safe Area ガイド・ソフトキーボード模擬・ズーム倍率・タッチカーソル）を追加しました。
- Chromium CDP ストリーム接続時に、端末プリセット・縦横回転・タッチ・ライト/ダークを本物のブラウザエンジンへ適用するモバイルエミュレーションと、画面タップ/スワイプ/キー/テキスト入力転送を追加しました。
- ネイティブ OS エミュレーター連携として、Android AVD の検出・起動/停止・ADB 入力（タップ・スワイプ・戻る/ホーム/アプリ切替/決定キー・安全なテキスト送信）および macOS + Xcode 向け iOS Simulator（`xcrun simctl`）アダプタを追加しました。

## [0.3.0] - 2026-12-26

### 追加

- 差分画面に、モデル別の単価と入出力トークン数から算出した LLM の推定料金（米ドル）を表示するようにしました。
- チャットにセッション中の入出力トークン数と推定料金の累計を追加しました。累計は手動でリセットでき、プロジェクトの切り替え時にもリセットされます。
- デスクトップ版の配布形式に Linux x64 向けの AppImage と Intel Mac（x86_64）向けの DMG を追加しました。

### 変更

- `runner.ts` をランタイム検出とプロセス管理、`resolver.ts` をパス解決とソース候補の採点に分け、それぞれ専用のモジュールに移しました。
- リリース時の Rust キャッシュをプラットフォーム別に分け、Linux x64 のビルド環境を Ubuntu 22.04 に固定しました。AppImage に必要なファイルが含まれていることも検証するようにしました。
- `SECURITY.md` に、版番号付きリリースのうち最新のものをセキュリティサポートの対象とすることを明記しました。
- `DeferredFeature` の読み込み失敗時の表示や、読み込み中の Escape キーの動作を検証するテストを追加しました。

### 修正

- IME での変換中に Escape キーを押しても設定画面が閉じないようにしました。
- 変更案のプレビューを閉じたときに、開く前の操作要素にフォーカスが戻るようにしました。
- リリースノートの抽出時に、コードブロック内の見出しをリリースの区切りと誤認しないようにしました。
- 受け入れテスト `AC-3A-45` 専用の一時ディレクトリを用意し、並行して動く他のテストのファイルを誤検出しないようにしました。

## [0.2.0] - 2026-12-26

### 修正

- `PixelDiffModal` の操作ラベルを見直し、表示ラベルをアクセシブルな名前に含める WCAG 2.5.3 の要件に対応しました（Track 1）。
- `ProposalPreviewModal` で iframe の読み込み中にオーバーレイを表示するようにしました（Track 1）。
- `inspector-client.js` で `MutationObserver` を使い、HMR や Shadow DOM の変更後に選択オーバーレイを再同期するようにしました（Track 1）。

### 変更

- 受け入れテスト `AC-3C-96` を AST ベースの検証に切り替えました（Track 1）。
- `server/routes/api.ts` のルート定義を機能領域ごとのサブルーターに分割しました（Track 2）。
- `React.lazy` でコード分割し、遅延読み込み時のエラーを `DeferredFeature` のエラーバウンダリで処理するようにしました（Track 3）。
- `release.yml` で、リリースタグに対応するリリースノートを `CHANGELOG.md` から自動抽出するようにしました（Track 4）。

## [0.1.0] - 2026-12-26

### 追加

- ローカルプロジェクトのリアルタイムプレビューと、自然言語の指示による UI 編集。
- プレビュー上の要素を選んでソース候補を探せる要素インスペクター。React 19 の `_debugStack` はソース位置を推定する手がかりとして使用します。
- 変更案の承認前に動作を確認できるライブプレビュー。
- コード差分と、ピクセル差分のヒートマップ・オーバーレイ・ワイプによる比較。
- 編集履歴、取り消し・やり直し、チェックポイントへの復元。
- Git リポジトリの取り込みと、HEAD に対する作業ツリーの差分表示。
- 複数のランタイムやフレームワークの自動検出と開発サーバーの起動。
- Tauri v2 ベースのデスクトップインストーラー。Linux は DEB、Windows は NSIS と MSI、macOS は DMG を提供します。

[Unreleased]: https://github.com/machaniconico/UImaneger/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/machaniconico/UImaneger/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/machaniconico/UImaneger/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/machaniconico/UImaneger/releases/tag/v0.1.0
