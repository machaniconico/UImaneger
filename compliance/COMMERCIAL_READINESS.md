# Commercial readiness

評価日: 2026-12-25

現在判定: `COMMERCIAL-READINESS: BLOCKED`

テスト成功は技術品質の証拠ですが、権利、privacy、配布、運用を含む販売可否の承認ではありません。

## Evidence available

- `npm run verify` は全項目 PASS（依存バージョン固定と lockfile 整合、notices 鮮度検査、TypeScript、selftest、Vitest、production build）。
- `npm run build:server` は PASS。
- `npm run e2e` は Chromium 4/4 PASS（Playwright 1.65.0、偽 Anthropic API）。
- Tauri 2 は `npm run desktop:check` が PASS、`npm run desktop:test` は 17/17 PASS、`npm run desktop:build -- --bundles deb` で `.deb` 生成と隔離スモークテスト PASS。
- 固定版の npm 11.10.1 で `npm run sbom` を実行し、CycloneDX 形式の `sbom.cdx.json` に 162 コンポーネントを記録した。生成失敗時は既存ファイルを保持する。
- 第三者ライセンス台帳は `npm run notices` で `THIRD_PARTY_NOTICES.md` に 43 件を記録（MIT / Unlicense / Apache-2.0）。対象は本番依存と配布物に含まれる React/Tailwind/TypeScript の閉包で、`.deb` パッケージにも同梱する。`verify` で鮮度と許可ライセンスを検査する。
- `npm run audit` は脆弱性 0 件で PASS（終了コード 0）。CI の `audit` job で毎 push 実行する。
  - `hono` は `4.13.28` に固定し、low の検出を解消した。
  - `jsdom@29.1.1` の推移依存 `parse5` は lockfile で `8.1.1` に更新し、high の検出を解消した。
- SAST: semgrep 1.168.0(`p/javascript` `p/typescript` `p/secrets` `p/nodejsscan`)を CI の `sast` job で毎 push 実行(検出で失敗)。2026-11-27 時点 0 件。初回 5 件のうち 2 件(一時ディレクトリ名の非暗号乱数)を修正、4 箇所の誤検知は理由付き `nosemgrep` で抑止
- Secret scan: gitleaks 8.30.1 で git 履歴全体を CI の `secret-scan` job で検査。許可は `.gitleaks.toml` の RFC 6455 サンプルキーのみ。2026-11-27 時点 37 commits で 0 件
- 脅威モデル: `THREAT_MODEL.md`(信頼境界、T1〜T11 の対策と証跡テスト、受容リスク)
- 外部サービス記録: `THIRD_PARTY_SERVICES.md`
- 現在の対応範囲と未検証 runtime: `../README.md` と `../SPEC.md`

## Open blockers

| Gate | 状態 | 完了に必要な証跡 |
|---|---|---|
| 製品の権利 | BLOCKED | repository の製品 license、著作権者、販売主体の確定 |
| OSS / assets | HUMAN-REVIEW | npm 依存の台帳と許可リスト検査は自動化済み。`standardwebhooks@1.0.0` は npm に LICENSE 本文が無く upstream 参照。font・icon・asset の確認と法務の最終承認が残る |
| Anthropic terms / privacy | HUMAN-REVIEW | `THIRD_PARTY_SERVICES.md` の release blockers 解消 |
| Security | BLOCKED | 2026-11-27 の脅威レビューで出た CSRF(別ポート localhost からの単純リクエスト)、プレビュープロキシの DNS rebinding、子プロセスへの API キー継承を修正済み(受け入れテスト `tests/acceptance/` 41 件、異系統レビュー 2 系統 APPROVE、最終受け入れ PASS)。脅威モデルは `THREAT_MODEL.md` に記録。依存 scan・SAST・secret scan は CI 化済み（過去の run 46016436860 では全 PASS）。残りは配布 artifact scan、第三者による侵入試験 |
| Browser E2E | PARTIAL | `npm run e2e:all`(Playwright 1.65.0、偽 Anthropic API、同梱 Vite+React サンプルの一時複製)で open・select・proposal・apply・undo と、別タブでの状態保持つき HMR を検証。GitHub Actions(run 46042774173、commit `07eae82`)で Ubuntu・macOS の Chromium/Firefox/WebKit、Windows の Chromium/Firefox が PASS。残り: 実 API キーでの確認 |
| Runtime matrix | PASS | GitHub Actions(run 46042774173、commit `07eae82`)で Ubuntu は 21 構成すべて(node・python・php・go・java・dotnet・ruby・elixir を必須化)、Windows は Node 系 12 構成と Django・PHP・Laravel・Go・Spring Boot(Maven/Gradle)・ASP.NET Core、macOS は Node 系と Django・Go・Spring Boot が PASS。ローカル(WSL2)は 19 PASS / 2 SKIP。Rails・Phoenix の Windows / macOS、PHP・.NET の macOS は対象外 |
| Distribution | BLOCKED | installer/package、署名、artifact hash、更新、rollback の確認 |
| Operations | PARTIAL | 脆弱性受付は GitHub Private vulnerability reporting を 2026-11-28 に有効化し、手順を `../SECURITY.md` に記載。残り: 応答期限などのサポート条件、support 窓口、incident response と data deletion の手順(販売主体の決定後) |
| Legal / store | HUMAN-REVIEW | 対象国、販売経路、価格、返金、規約、表示義務の専門家確認 |

## Release rule

直近 commit から作成した配布 artifact に対して、上記の権利・規約・security blocker がすべて解消され、tool version 付き検査結果、SBOM、license 台帳、artifact hash、署名、例外承認が紐付いた場合だけ `COMMERCIAL-READINESS: PASS` とする。
