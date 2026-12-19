import { beforeAll, vi } from "vitest";
import { EventEmitter } from "node:events";

// 受け入れテストの簡易 startTarget モックに RunningTarget の必須項目を補う。
// 起動待ち・呼び出し回数・ポートの制御は元のモックに任せる。
beforeAll(async ({}, suite) => {
  if (!suite.file?.filepath.includes("/tests/acceptance/")) return;
  const { startTarget, detectRunner } = await import("../server/lib/runner.ts");
  if (!vi.isMockFunction(startTarget)) return;
  const start = startTarget.getMockImplementation();
  if (!start) return;

  startTarget.mockImplementation(async (...args) => {
    const target = await start(...args);
    target.plan ??= detectRunner(args[0], args[1], args[2]);
    target.logs ??= [];
    if (typeof target.proc.once !== "function") {
      // 架空の PID を OS に渡さず、killGroup のシグナルで終了する。
      const proc = Object.assign(new EventEmitter(), target.proc, {
        pid: 0,
        kill() {
          proc.exitCode = 0;
          proc.emit("exit", 0);
          return true;
        },
      });
      target.proc = proc;
    }
    return target;
  });
  return () => { startTarget.mockImplementation(start); };
});
