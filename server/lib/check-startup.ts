// `npm run dev` の並行起動(concurrently)前に共通の起動設定検証とホスト解決を実行し、
// 不正ポート・解決不能ホスト等で vite.config.ts の生スタックが出る前に 1 行の日本語診断で終了する。
import "./env.ts";
import { resolveBindHost, validateStartupConfig } from "./startup-config.ts";

const config = validateStartupConfig();
if (config.errors.length > 0) {
  for (const message of config.errors) console.error(message);
  process.exit(1);
}

const resolved = await resolveBindHost(config.host, config.allowRemote);
if (!resolved.ok) {
  console.error(resolved.error);
  process.exit(1);
}
