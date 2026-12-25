# UImaneger Current Specification

この文書は現在の実装契約を記述します。将来構想ではありません。

## Product Boundary

UImaneger は、信頼できるコードをローカルで扱う単一ユーザー向け開発ツールです。対象プロジェクトの開発サーバを子プロセスとして起動し、HTTP プロキシ経由で before/after プレビューを表示します。共有ホスティング、認証付き SaaS、本番サイト編集は対象外です。

基本フロー:

1. ローカルディレクトリまたは Git URL を開く。
2. 起動方法を検出するか、ユーザー指定コマンドを実行する。
3. Git HEAD の before と作業ツリーの after を別ポートで配信する。
4. プレビューで要素を選択し、ソース位置または候補を解決する。
5. LLM 編集または決定的インライン編集の結果から unified diff を作る。
6. ユーザー承認後だけ atomic write し、undo 情報を保持する。

## LLM 設定

- プロバイダは Anthropic（既定）、OpenAI、Gemini。モデル ID は英数字から始まる英数字と `._-` の計 128 文字以内。各プロバイダの保存済みキーは環境変数より優先する。
- `GET /api/settings/llm` はモデルとキーの有無・出所、保存状態を返す。キーは返さない。`PUT` は 16 KiB までの部分更新で、省略は維持、`null` はモデルまたはキーの削除。保存は全プロジェクトに反映する。
- `POST /api/settings/llm/verify` は保存せずモデル取得で認証を確認する。制限は同時 1 件、15 秒。検証結果は HTTP 200 の `ok` で判定する。
- `/api/status` は provider、model、hasKey を返す。`/api/health` は ok、provider、hasKey のみ。`/health` は従来どおりテキストの ok。
- 編集開始時にプロバイダとモデルを固定する。OpenAI と Gemini は設定モデルだけを許可し、ストリームの終了理由がない応答は破棄する。Gemini は GIF を拒否する。

## Runtime Detection

判定優先順位は、強いバックエンド指標、Node framework/package script、汎用ファイル指標です。Rails などが Vite を資産ビルドに併用していても、アプリサーバを優先します。

自動判定:

- Node / Deno: Next.js、Nuxt、React Router、Remix、SvelteKit、Astro、SolidStart、Qwik、Docusaurus、Eleventy、Gatsby、Vite、Angular、Vue CLI、Create React App、`dev`/`start` script、Deno / Fresh
- Desktop / Mobile (Web ベース): Tauri (Web UI)、Electron (Renderer)、Capacitor、Ionic、Expo (Web)、Flutter (Web)
- Backend: Rails、Django、FastAPI、Flask、Laravel、Symfony、PHP、Go、Rust Web / Trunk、Spring Boot Maven/Gradle、Quarkus Maven/Gradle、ASP.NET Core、Phoenix、Sinatra / Rack
- Static Site Generators & Static: Hugo、Jekyll、同梱の read-only HTTP server

汎用ライブラリをサーバとして誤起動しないため、Go はルートの `package main` と `func main`、PHP は `index.php`、Django は標準的な `manage.py`、FastAPI/Flask は依存宣言と単一の明確なエントリポイント、Rust は `[dependencies]` の Web クレートと曖昧でない `src/main.rs` を要求します。Django / FastAPI / Flask はプロジェクト直下の `.venv`、`venv`、PATH 上の `python`/`python3` の順に起動用の Python を選びます。

Node の package manager は `packageManager`、pnpm/Yarn/Bun lockfile、npm fallback の順で決めます。Windows の `.cmd`/`.bat` と package-manager shim は `cmd.exe` 経由で起動します。待受は `127.0.0.1` と `::1` の実アドレスを確認し、既存 listener を対象プロセスと誤認しません。

手動コマンドは単一行 2,000 文字までです。ループバック bind とローカル Host の両方を満たす要求だけ受理し、`PORT` を環境変数で渡します。

## Preview Proxy

- HTTP request/response と WebSocket upgrade を中継する。
- target の実待受アドレスが IPv4/IPv6 のどちらかを保持する。
- target 自身への absolute redirect は `http://localhost:<proxyPort>` へ直す。
- UTF-8/ASCII `text/html` に `<script src="/__uim/inspector.js">` をストリーム注入する。
- Inspector script は proxy origin から `no-store` で配信する。
- HTML の既存 CSP directive を維持し、`frame-ancestors` と同一 origin script 許可だけを補正する。
- XHTML、非 UTF-8、圧縮済み response は byte-preserving pass-through とする。
- non-HTML と content-type 不明の non-HTML は全量 buffer しない。
- HEAD、1xx、204、304 に body を注入しない。

厳格な meta CSP、nonce + `strict-dynamic`、closed Shadow DOM、cross-origin nested iframe は Inspector 非対応です。

## Inspector Descriptor

Inspector は localhost family の親 origin と handshake した後だけ `postMessage` します。wildcard target origin は使いません。

```ts
interface DomDescriptor {
  tag: string;
  id?: string;
  classes: string[];
  attrs: Record<string, string>;
  textSnippet?: string;
  domPath: string;
  rect?: { x: number; y: number; width: number; height: number };
  source?: { fileName: string; lineNumber: number; columnNumber?: number; approximate?: boolean };
  vue?: { framework: string; name: string; props?: Record<string, primitive> };
  svelte?: { framework: string; source?: Partial<SourceLocation> };
  hints?: Record<string, string>;
}
```

Pointer event は `composedPath()` の最内側 Element を使用し、open Shadow Root は keyboard candidate 収集でも再帰走査します。

## Source Resolution

実装は2段階です。

1. Source metadata: absolute path、project-relative path、`/src/...`、Vite の `/@fs/...`、HTTP(S)・`file:` URL を project root 内の実在ファイルへ正規化する。正確なソース位置として受け取った行番号と手がかりが整合する場合は high confidence。
2. Heuristic search: text、id、安定属性、Vue component 名、固有 class を ripgrep または Node fallback で検索し、希少性と authoring file を加味して順位付けする。

候補同率、弱い信号、JSON/CSS など非 authoring file の一致は low confidence とし、モデル編集を開始せず候補選択を要求します。source line が現在のファイル範囲外なら candidate で再検証して medium 以下に落とします。

React の開発ビルドでは fiber の `_debugSource` を優先します。React 19 の `_debugStack` は最初のアプリ側フレームを `approximate: true` として扱います。スタックの行・列は変換後の座標なので、ファイルだけを手がかりにして、元のソースをテキスト・ID・属性などで再照合します。ファイル内の再照合で候補を一意に絞れない場合の confidence は medium 以下です。Vue/Svelte の private runtime property は存在する場合だけ補助的に利用します。Angular と production/minified build のソース位置取得には対応していません。

## Edit Safety

- API body は 2 MiB まで。
- descriptor と instruction を型検証する。
- realpath により project root 外と symlink escape を拒否する。
- UTF-8 でないファイルは編集しない。
- CRLF、末尾改行、UTF-8 BOM を維持する。
- proposal はメモリ内 TTL 30 分、最大 100 件。
- apply は original bytes を比較し、外部変更後の stale proposal を拒否する。
- file 単位 lock と proposal 単位 in-flight guard で二重適用を防ぐ。
- atomic rename 後に undo entry を最大 50 件保持する。

## 編集・レビュー拡張（Phase 4a〜5）

- Output Validator で提案の構文を事前検証する。ReviewDock の広い表示領域で複数ファイルの差分をレビューし、`POST /api/edit/derive` で採用するハンク・ファイルだけの提案を作る。
- 選択要素とピン留めファイルを併用し、プロジェクトの規約とデザイントークンを自動収集する。Search/Replace による部分編集に失敗した場合は全文生成へフォールバックする。同じ複数ファイルを対象とする提案は、適用前に追加指示で更新できる。
- 参照用の編集履歴はプロジェクト外の設定ディレクトリに永続化し、Undo スタックはセッション内のメモリに保持する。ファイルや行は `vscode://` リンクから開ける。
- 編集レシピは `GET/POST /api/edit/recipes` と `DELETE /api/edit/recipes/:id` で扱う。ビルトインは 4 件、プロジェクトの `.uim/recipes.json` は 64 KiB まで、ユーザー定義は最大 50 件。
- セッションチェックポイントは `GET/POST /api/edit/checkpoints` と `DELETE /api/edit/checkpoints/:id` で扱い、セッション内のメモリに最大 20 件保持する。`POST /api/edit/checkpoints/:id/restore` は書き込み前に履歴とファイル内容を照合し、外部変更などで整合しない場合は 409 `STALE_CHECKPOINT` を返す。
- Before/After の画像を Canvas でピクセル比較し、差分をヒートマップで表示する。追加依存はない。
- `POST /api/edit/quick` は LLM を使わず、`.tsx` / `.jsx` の指定行でタグ名が一意に一致する要素の静的テキストや class を編集する。`approximate: true` のソース位置は 400 で拒否する。既存の Output Validator と Proposal Store を経由し、ユーザー承認後に atomic write する。
- B5 Pre-approval Live Preview は `GET/POST/DELETE /api/edit/proposal-preview` で状態取得・起動・停止を行う。提案は隔離したスナップショットに反映し、専用の開発サーバーをループバックプロキシ経由で表示する。設定・ビルド・サーバーファイルを含む提案は 400 で拒否し、適用・却下・プロジェクト切り替え・シャットダウン時に自動停止する。

## Git パネル

- `GET /api/git/status` は従来の `changes` に加え、プロジェクト相対の `entries`（XY、パス、リネーム元、保護フラグ）、`head`、`beforeHead` を返す。
- `GET /api/git/diff?file=...` は HEAD と作業ツリーの unified diff を返す。`expectedRoot` は任意。バイナリ、不正 UTF-8、片側が 2 MiB を超える場合は内容を返さない。出力は 512 KiB までで、行単位で切り詰める。
- `POST /api/git/discard` は `file`、`expectedRoot`、`confirm: true` を必須とする。履歴ロック内で 1 ファイルだけを HEAD に復元し、HEAD にない新規ファイルなら index からも作業ツリーからも削除する。履歴への記録と undo は行わない。マージなどの進行中は 409 を返す。
- `POST /api/git/resync-before` は `expectedRoot` を必須とする。ライフサイクルロック内で一時 worktree を detached HEAD に更新し、編集前の iframe だけを再生成する。snapshot と none では変更せず `resynced: false` を返す。
- `POST /api/git/commit` の部分コミットは最大 400 パスを受け取り、選択パスを NUL 区切りで Git の標準入力に渡す。AD / RD の index にしかないパスはコミット対象から除外し、コミットできる変更が残らない場合や `.gitignore` 対象の未追跡ファイルを含む場合は 409 を返す。

## Clone And Dependencies

許可する remote は HTTPS、SSH、scp-like `git@host:path` です。平文の Git protocol、`file:`、Git ext transport、option-like input は拒否します。Clone は depth 1、非対話、120 秒 timeout で実行し、URL fingerprint を directory 名へ含めます。既存 directory は `.git` と origin 一致を確認します。

Node dependency install は lifecycle script を無効化し、5 分 timeout で実行します。非 Node dependency install と複数候補 monorepo の app 選択は自動化しません。

## デスクトップシェル（Tauri 2）

- `npm run build:server` は `dist-server/index.mjs` を生成する。Tauri は配布版を `node dist-server/index.mjs --production` で直接起動し、UI と API を同一 Origin（`http://127.0.0.1:<port>`）で提供する。
- Unix では SIGINT / SIGTERM / SIGHUP を捕捉し、サーバのプロセスグループに SIGTERM を送って最大 8 秒待つ。残ったプロセスは強制終了する。サーバの起動失敗や `dist/index.html` の未ビルド時にはエラーページを表示する。

## Verification Levels

- Runtime integration: Vite + React sample、generic Node server、bundled static server、proxy HTTP/WebSocket/streaming
- Unit/integration: framework plan、package manager、resolver、API proposal/apply/undo、security middleware、React UI
- Build gate: package policy、TypeScript、selftests、Vitest、Vite production build
- Runtime matrix は `npm run runtime-matrix` で本体の自動起動、HTTP 応答、プロセスツリーとポートの解放を検証します。Vite + React、Create React App、Vue CLI、Angular は配信 JavaScript 内のマーカーも検証します。2026-11-27 の WSL2 / Node 22 での実測は 19 PASS、2 SKIP、0 FAIL です。SKIP の Rails と Phoenix は CI(Ubuntu、Ruby 3.4 / Elixir 1.18)で実起動して検証します。CI 対象は README の対応範囲を参照してください。
- Browser E2E: Playwright と偽 Anthropic API で要素選択から提案・適用・Undo までを検証する。
- Not automated: real provider requests、installer/signing

## Commercial Status

この repository の現状は `COMMERCIAL-READINESS: BLOCKED` です。製品の権利・販売主体、法務承認、配布 artifact と署名、運用上の残課題は [Commercial readiness](compliance/COMMERCIAL_READINESS.md) に記録します。
