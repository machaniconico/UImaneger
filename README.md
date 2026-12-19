# UImaneger

ローカルで動く、リアルタイムプレビューと自然言語UI編集のツールです。対象プロジェクトを開発サーバで起動し、プレビュー上で選んだ要素に対する変更案を差分で確認してから適用できます。

## 主な機能

- ローカルパスまたは Git リポジトリ URL を開く
- 左に操作、中央に編集前、右に変更後を表示
- 要素選択からソース候補を検索し、Anthropic / OpenAI / Gemini で変更案を生成
- 差分の承認、却下、undo
- 参考画像・スクリーンショットの添付(最大 3 枚・各 1 MiB・合計 1.5 MiB、PNG / JPEG / WebP / GIF。ファイル選択・ペースト・ドロップ、ストリームプレビュー接続中は現在画面の取得も可)
- 要素を選ばずにファイルを直接指定して編集(最大 5 ファイル)。複数ファイルの変更はタブで確認し、一括で承認・却下・undo・redo
- npm、pnpm、Yarn、Bun のプロジェクト宣言または lockfile を尊重
- IPv4/IPv6 ループバック、WebSocket/HMR、UTF-8 HTML ストリーミングに対応

### Git パネル

変更一覧でファイルを選ぶと、ステージ済みの変更も含めて HEAD と現在の内容を比較できます。最大 200 件まで表示します。隠しファイルや `node_modules` は差分表示と破棄の対象外です。

「破棄」で対象名と処理内容を確認し、「破棄する」で確定します。追跡済みファイルはステージと作業ツリーを HEAD に戻します。HEAD にない新規ファイルはステージ済みでも削除します。**破棄は取り消せません。** Esc または「キャンセル」で確定前に戻れます。

コミット後に「編集前(HEAD)を最新化」を押すと、worktree 方式の編集前だけを再読み込みします。開発サーバーは再起動しません。依存関係や起動設定を変更した場合は、プレビューの再起動が必要になることがあります。

## 対応範囲

「自動起動」と「選択要素からのソース特定」は別の機能です。自動起動できても、常に正確な file:line を取得できるわけではありません。

| 区分 | 対象 | 現在の検証状態 |
|---|---|---|
| 実プロセス検証済み | Vite + React の同梱サンプル、静的 HTML、汎用 Node `dev` script | Windows の CI 相当テストで起動と HTTP 応答を確認 |
| 実プロセス検証済み(CI) | Next.js、Nuxt、React Router、Remix、SvelteKit、Astro、Eleventy、Docusaurus、Angular、Vue CLI、Create React App、Vite + React、静的 HTML、汎用 Node `dev` script、Deno | Ubuntu / Windows / macOS の runtime matrix で毎 push 実行（Eleventy / Docusaurus / Deno は Ubuntu で実行） |
| 実プロセス検証済み(CI) | Django、FastAPI、Flask、Laravel、Symfony、PHP (`index.php`)、Go、Rust Web、Spring Boot (Maven/Gradle)、ASP.NET Core、Hugo | Ubuntu / Windows / macOS の runtime matrix で毎 push 実行（Rust / Hugo は Ubuntu で実行） |
| 実プロセス検証済み(CI) | Rails、Sinatra、Jekyll、Phoenix | Ubuntu の runtime matrix(Ruby 3.4 / Elixir 1.18)で毎 push 実行。Windows では未実行 |
| 自動検出(単体検証済み) | SolidStart、Qwik、Gatsby、Fresh、Trunk、Quarkus (Maven/Gradle)、Rack、Tauri (Web UI)、Electron (Renderer)、Capacitor、Ionic、Expo (Web)、Flutter (Web) | `runner.test.ts` / `runner-selftest.mjs` で検出・起動プランを検証 |
| 手動コマンド | 任意エントリの Python/Rust/Java 構成、独自サーバ、複数アプリの monorepo | 「起動設定」でコマンドを指定。`PORT` 環境変数が渡される |

自動判定は誤起動を避けるため、強いマーカーがある構成に限定しています。Go はルートの `package main` と `func main`、PHP は `index.php`、Django は標準的な `manage.py` を確認します。monorepo でルートに起動 script がない場合は、対象アプリのディレクトリをローカルパスとして開いてください。

### ソース特定

1. runtime から実在する project 内 source path と line が得られた場合は高確度で採用します。
2. それ以外は text、id、固有 class、`data-testid`、`aria-label`、Vue component 名などを検索して候補を評価します。
3. 曖昧な一致や JSON/CSS など非テンプレートファイルの一致は自動編集せず、候補選択を求めます。

React の private `fiber._debugSource` は React/version/build 設定に依存し、React 19 での精密解決は保証しません。Vue/Svelte の runtime metadata も補助信号です。Angular 専用の精密アダプタは未実装です。

対象テンプレートには TSX/JSX、Vue、Svelte、Astro、HTML、ERB、Blade/PHP、Razor/CSHTML、JSP、Twig、Jinja、Liquid、HEEx などを含みます。ビルド済み・minify 済み成果物から元ソースを完全に復元する機能ではありません。

### プレビュー制約

- Inspector 注入対象は identity encoding の UTF-8/ASCII `text/html` です。
- `application/xhtml+xml`、非 UTF-8 HTML、upstream が圧縮を強制した HTML は壊さず中継しますが、要素選択は利用できません。
- 既存 CSP は維持し、同一 origin の Inspector script を許可します。meta CSP、nonce + `strict-dynamic` など特に厳しいポリシーでは注入がブロックされる場合があります。
- open Shadow DOM は選択できます。closed Shadow DOM と cross-origin の子 iframe 内部は対象外です。

## セットアップ

前提は Node.js 22.18 以上 25 未満(`package.json` の `engines` と同じ範囲)、npm 10 以上です。サーバは `tsx` 経由で TypeScript を実行するため、Node 組み込みの型注釈除去には依存しません。この範囲はこのリポジトリで検証している Node のバージョンです。対象プロジェクト側の runtime と依存関係は別途必要です。

```bash
npm install
npm run dev
```

先に `.env.example` を `.env` へ複製してください。`.env` はリポジトリ直下のものを読み込みます(起動した場所には依存しません)。PowerShell では
`Copy-Item .env.example .env`、bash では `cp .env.example .env` を使えます。

ブラウザで [http://localhost:5173](http://localhost:5173) を開きます。左上の「LLM 設定を開く」でプロバイダを選び、API キーを入力します。「接続を検証」はモデル情報を取得します。生成は行わず、入力内容も保存しません。「保存」で全プロジェクトの次の編集から設定が反映されます。

| プロバイダ | 既定モデル | キーの環境変数 |
|---|---|---|
| Anthropic（初期選択） | `UIM_EDIT_MODEL`（既定 `claude-opus-4-8`） | `ANTHROPIC_API_KEY` |
| OpenAI | `gpt-5.4-mini` | `OPENAI_API_KEY` |
| Gemini | `gemini-3.6-flash` | `GEMINI_API_KEY` |

キーをファイルに保存したくない場合は環境変数や `.env` でも設定できます。保存済みキーが優先され、「キーを削除」で即座に環境変数に戻ります。キー欄を空のまま保存するとキーを維持し、モデル欄を空にすると既定モデルに戻ります。Gemini で画像を添付する場合は PNG、JPEG、WebP を使用してください。

設定ファイルは平文です。Linux では `$XDG_CONFIG_HOME/uimaneger/llm-settings.json`（未指定時は `~/.config/uimaneger/llm-settings.json`）、macOS では `~/Library/Application Support/UImaneger/llm-settings.json`、Windows では `%APPDATA%\UImaneger\llm-settings.json` に保存します。`UIM_LLM_SETTINGS_PATH` で変更する場合はプロジェクト外の絶対パスを指定してください。POSIX では所有者だけが読み書き可能です。送信先は各社の公式 API に固定され、`ANTHROPIC_BASE_URL` などは無視されます。

同梱サンプルは次の絶対パスで開けます。

```text
<repository>/examples/sample-app
```

UI の Vite は `strictPort` で起動するため、5173(`UIM_CLIENT_PORT`)が使用中なら別ポートへ逃げずに起動失敗します。API はこのポートの Origin だけを UI として信頼するので、変更する場合は `.env` の `UIM_CLIENT_PORT` を書き換えてください。

ビルド済み UI をサーバ 1 つで配信する場合は `npm run start:prod` を使います(`npm run build` の後に `--production` 付きで起動)。このモードでは UI と API が同一 origin(既定 [http://localhost:5174](http://localhost:5174))になり、5173 の Origin は信頼しません。`npm start` 単独は API のみの開発用モードです。

Git clone 後の Node 依存導入は npm/pnpm/Yarn/Bun を検出し、lifecycle script を無効にして実行します(pnpm は `.pnpmfile.cjs` も無効)。Yarn 2 以降はリポジトリの `.yarnrc.yml` が指す `yarnPath` や plugin を Yarn 自身が読み込むため、install 時点でそのリポジトリのコードが動く可能性があります。Ruby、Python、PHP、Go、Java、.NET、Elixir などの依存導入は自動化していません。
Clone URL は HTTPS、SSH URL、scp-like `git@host:path` のみ受け付けます。平文の Git protocol、ローカル `file:`、Git ext transport は拒否します。

## セキュリティ

このアプリはローカル単一ユーザー向けです。認証付きの共有サービスではありません。

- コントロール API とプレビュープロキシは既定で `127.0.0.1` のみに bind します。
- コントロール API は、Origin ヘッダがある場合 UI の origin(`http://{localhost|127.0.0.1|[::1]}:{UIM_SERVER_PORT}`、開発時はさらに `UIM_CLIENT_PORT`)と完全一致したものだけを受け付けます。別ポートの localhost ページ、`null`、`https`、`*.localhost` は 403 です。許可 Origin は起動ログに出力します。
- Host はホスト名 `localhost`、`127.0.0.1`、`::1` のみ許可します(ポートは問いません。`*.localhost` は対象外)。`Sec-Fetch-Site` が `same-site` / `cross-site` の要求も拒否します。CORS 応答ヘッダは出しません。
- 状態を変更する API(GET/HEAD/OPTIONS 以外)は `Content-Type: application/json` を必須とし、それ以外は 415 を返します。フォームや `text/plain` の単純リクエストによる CSRF を防ぐためです。
- プレビュープロキシも、Host がループバック名でない要求と、Origin がプロキシ自身の origin(`http://{localhost|127.0.0.1|[::1]}:{プロキシのポート}`)と一致しない要求を、HTTP・WebSocket とも 403 で拒否します(DNS rebinding 対策)。
- 対象 dev server のポートへの直接アクセスはプレビュープロキシを通らないため、Host 検査は対象フレームワーク側に依存します。
- 開発サーバ、git、依存インストールなどの子プロセスには、`ANTHROPIC_*`、`UIM_*` と `.env` から読み込んだキーを渡しません。
- 任意の起動コマンドは、サーバ自体もループバック bind の場合にだけ許可します。
- Clone したプロジェクトの install では lifecycle script と pnpm の `.pnpmfile.cjs` を無効化します。ただし Yarn 2 以降の `yarnPath`・plugin は install 時に読み込まれ、clone 後は検出した開発サーバも自動起動するため、そのプロジェクトのコードが現在ユーザー権限で実行されます。信頼できるリポジトリだけを開いてください。
- `.git`・`node_modules`・隠しファイル(先頭が `.` の名前。`.env` を含む)は編集の対象外です(symlink 経由も含め 403)。Static モードの配信でも返しません。
- プレビューを iframe に埋め込めるのは UI の origin だけです(開発時は `UIM_CLIENT_PORT`、本番は `UIM_SERVER_PORT`)。
- 編集時は対象ファイル全体、指示、DOM の補助情報、添付した画像が選択したプロバイダの API へ送信されます。秘密、個人情報、契約上送信できないコードを対象にしないでください。
- 想定する脅威、対策、受容したリスクは [THREAT_MODEL.md](./compliance/THREAT_MODEL.md) にまとめています。脆弱性の報告方法は [SECURITY.md](./SECURITY.md) を参照してください。
- `UIM_HOST` による LAN 公開はサポート対象外です。ループバック以外(`0.0.0.0` など)を指定すると、`UIM_ALLOW_REMOTE=1` を併せて設定しない限り起動を拒否します。許可した場合も認証なしの API がネットワークに出るため、認証やTLSなしで外部公開しないでください。

## 開発と検証

```bash
npm run policy
npm run typecheck
npm run test:ci
npm run build
npm run verify
npm run sbom
npm run audit
npm run notices
npm run e2e          # 実ブラウザ E2E(Chromium)
npm run e2e:all      # Chromium / Firefox / WebKit(WebKit は Linux で `npx playwright install --with-deps webkit` が必要)
```

`npm run verify` は依存ポリシー、型検査、runner/resolver selftest、Vitest、production build を実行します。実 API キーを使うブラウザ全体の編集フローは CI 対象外です。

### Runtime matrix

2026-11-27 のローカル実測は WSL2 / Node 22 で 19 PASS、2 SKIP、0 FAIL でした。Rails と Phoenix はローカルにランタイムが無く SKIP でしたが、CI(Ubuntu)では実起動して PASS しています。

`npm run runtime-matrix` は一時ディレクトリに fixture を生成し、本体の自動検出で起動します。トップページの HTTP 200 と fixture 固有のマーカーを確認します。Vite + React、Create React App、Vue CLI、Angular は配信された JavaScript にも同じマーカーが含まれることを確認します。停止後はプロセスツリーとポートの解放を検証します。依存の取得にはネットワーク接続が必要です。Django は一時 `.venv` に導入し、本体が検出した Python で起動します。

```bash
npm run runtime-matrix
RUNTIME_MATRIX_REQUIRE=node,python npm run runtime-matrix -- --only=node,python
npm run --silent runtime-matrix -- --json > runtime-matrix.json
```

`--only` と `RUNTIME_MATRIX_REQUIRE` には `node,node-extra,deno,python,php,go,rust,java,dotnet,ruby,elixir,hugo` を指定できます。必要な runtime や CLI が無い構成は理由付きの `SKIP` になり、`RUNTIME_MATRIX_REQUIRE` で指定した構成の `SKIP` は失敗になります。Spring Boot は JDK と Maven / Gradle、ASP.NET Core は .NET 10 SDK を使用します。JSON には Node のトップレベル依存と Django の仮想環境で解決されたパッケージのバージョンを記録します。GitHub Actions の `runtime-matrix` job は OS ごとの JSON を artifact として保存します。

詳細な現在仕様は [SPEC.md](./SPEC.md) を参照してください。
販売前の未解決ゲートは [COMMERCIAL_READINESS.md](./compliance/COMMERCIAL_READINESS.md)、外部サービスの確認記録は [THIRD_PARTY_SERVICES.md](./compliance/THIRD_PARTY_SERVICES.md) を参照してください。
