import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPreviewSync,
  FOLLOW_SETTLE_MS,
  FOLLOW_TIMEOUT_MS,
  LOOP_BURST_MAX,
  LOOP_BURST_WINDOW_MS,
  SCROLL_ECHO_MS,
} from "./preview-sync";

function setup() {
  let time = 1_000_000;
  const before = { navigate: vi.fn(), scrollTo: vi.fn() };
  const after = { navigate: vi.fn(), scrollTo: vi.fn() };
  const sync = createPreviewSync(
    (pane) => (pane === "before" ? before : after),
    () => time
  );
  return {
    sync,
    before,
    after,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe("createPreviewSync: ルート", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
    // 両ペインが "/" を読み込んだ状態から始める
    t.sync.expect("/");
    t.advance(FOLLOW_TIMEOUT_MS);
  });

  it("片方の移動をもう片方へ適用し、到着通知は送り返さない", () => {
    t.sync.route("before", "/settings", true);
    expect(t.after.navigate).toHaveBeenCalledWith("/settings");

    t.sync.route("after", "/settings", true);
    expect(t.before.navigate).not.toHaveBeenCalled();
  });

  it("追従先がリダイレクトされても送り返さない", () => {
    t.sync.route("before", "/dashboard", true);
    t.sync.route("after", "/login", true);
    expect(t.before.navigate).not.toHaveBeenCalled();
  });

  it("到着後しばらくすれば追従先での操作も同期する", () => {
    t.sync.route("before", "/a", true);
    t.sync.route("after", "/a", true);
    t.advance(FOLLOW_SETTLE_MS);
    t.sync.route("after", "/b", true);
    expect(t.before.navigate).toHaveBeenCalledWith("/b");
  });

  it("両ペインが /a に到着した 500ms 後の Before の移動は After へ 1 回届く", () => {
    t.sync.expect("/a");
    t.sync.route("before", "/a", true);
    t.sync.route("after", "/a", true);
    t.advance(500);

    t.sync.route("before", "/b", true);

    expect(t.after.navigate.mock.calls).toEqual([["/b"]]);
    expect(t.before.navigate).not.toHaveBeenCalled();
  });

  it("追従して到着したペインでの 500ms 後の操作も同期する", () => {
    t.sync.route("after", "/a", true);
    t.sync.route("before", "/a", true);
    t.advance(500);

    t.sync.route("before", "/b", true);

    expect(t.after.navigate.mock.calls).toEqual([["/b"]]);
  });

  it("到着直後に実行されるリダイレクトの往復も回数で打ち切る", () => {
    const redirect = { before: "/dashboard", after: "/login" };
    const handled = { before: 0, after: 0 };
    t.sync.route("before", "/dashboard", true);
    let loads = 0;
    while (loads < 100) {
      const pane = (["after", "before"] as const).find(
        (p) => t[p].navigate.mock.calls.length > handled[p]
      );
      if (!pane) break;
      const requested = t[pane].navigate.mock.calls[handled[pane]++][0] as string;
      loads++;
      t.advance(100);
      t.sync.route(pane, requested, true);
      t.advance(100);
      t.sync.route(pane, redirect[pane], true);
    }
    expect(loads).toBeLessThanOrEqual(LOOP_BURST_MAX);
  });

  it("読込に時間がかかってからのリダイレクトも送り返さない", () => {
    t.sync.route("before", "/dashboard", true);
    t.advance(FOLLOW_TIMEOUT_MS - 1);
    t.sync.route("after", "/login", true);
    expect(t.before.navigate).not.toHaveBeenCalled();
  });

  it("到着後に遅れて実行されるリダイレクトの往復は回数で打ち切る", () => {
    // 指示されたパスを開いた後、before は /dashboard へ、after は /login へ飛ばすアプリ
    const app = {
      before: { arrival: "/login", redirect: "/dashboard" },
      after: { arrival: "/dashboard", redirect: "/login" },
    };
    const handled = { before: 0, after: 0 };
    t.sync.route("before", "/dashboard", true);
    let loads = 0;
    // 移動指示を受けたペインだけが読込とリダイレクトを行う
    while (loads < 100) {
      const pane = (["after", "before"] as const).find(
        (p) => t[p].navigate.mock.calls.length > handled[p]
      );
      if (!pane) break;
      handled[pane]++;
      loads++;
      // 2 秒以上空く往復はユーザー操作と区別できないため、短時間の往復で確かめる
      t.advance(150);
      t.sync.route(pane, app[pane].arrival, true);
      t.advance(250);
      t.sync.route(pane, app[pane].redirect, true);
    }
    expect(loads).toBeLessThanOrEqual(LOOP_BURST_MAX);
  });

  function redirectBurst() {
    // 到着後、両ペインが毎回違うパスへ 50ms 間隔でリダイレクトし続けるアプリ
    t.sync.route("before", "/dashboard", true);
    t.sync.route("after", "/dashboard", true);
    for (let i = 1; i <= 100; i++) {
      t.advance(50);
      t.sync.route(i % 2 === 1 ? "before" : "after", `/login?state=${i}`, true);
    }
  }
  const navigations = () =>
    t.before.navigate.mock.calls.length + t.after.navigate.mock.calls.length;

  it("毎回違うパスへの高速なリダイレクトの往復も打ち切る", () => {
    redirectBurst();
    expect(navigations()).toBeLessThanOrEqual(LOOP_BURST_MAX + 1);
  });

  it("ユーザー操作のペースで / と /a を交互に行き来すると 10 回とも同期する", () => {
    for (let i = 0; i < 10; i++) {
      t.advance(3000);
      if (i % 2 === 0) {
        // After で /a へ移動し、Before が追従して到着する
        t.sync.route("after", "/a", true);
        t.sync.route("before", "/a", true);
      } else {
        // Before で / に戻り、After が追従して到着する
        t.sync.route("before", "/", true);
        t.sync.route("after", "/", true);
      }
    }
    expect(t.before.navigate.mock.calls).toEqual(Array(5).fill(["/a"]));
    expect(t.after.navigate.mock.calls).toEqual(Array(5).fill(["/"]));
  });

  it("500ms 間隔で Before=/dashboard・After=/login を交互に 100 回到着させても上限回数で止まる", () => {
    t.sync.route("before", "/dashboard", true);
    for (let i = 0; i < 100; i++) {
      const pane = i % 2 === 0 ? "after" : "before";
      // 指示された先へ到着し、すぐ自分の行き先(Before=/dashboard, After=/login)へリダイレクトする
      t.advance(100);
      t.sync.route(pane, pane === "after" ? "/dashboard" : "/login", true);
      t.advance(400);
      t.sync.route(pane, pane === "after" ? "/login" : "/dashboard", true);
    }
    expect(navigations()).toBeLessThanOrEqual(LOOP_BURST_MAX + 1);
  });

  it("626ms 間隔と 1000ms 間隔で Before=/dashboard と After=/login を交互に 100 回リダイレクトしても 5 回以下で止まる", () => {
    for (const interval of [626, 1000]) {
      t = setup();
      t.sync.expect("/");
      t.advance(FOLLOW_TIMEOUT_MS);
      t.sync.route("before", "/dashboard", true);
      for (let i = 0; i < 100; i++) {
        const pane = i % 2 === 0 ? "after" : "before";
        // 指示された先へ到着し、interval 後に自分の行き先(Before=/dashboard, After=/login)へリダイレクトする。
        // 送信間隔が窓(2.5 秒)に LOOP_BURST_MAX 回入らないので、往復の連続回数で止める必要がある
        t.advance(100);
        t.sync.route(pane, pane === "after" ? "/dashboard" : "/login", true);
        t.advance(interval - 100);
        t.sync.route(pane, pane === "after" ? "/login" : "/dashboard", true);
      }
      expect(navigations(), `interval=${interval}ms`).toBeLessThanOrEqual(5);
    }
  });

  it("読込 600ms 後に到着し、さらに 901ms 後にリダイレクトする /dashboard ↔ /login 交互往復 100 回が 5 回以下で止まる", () => {
    // 送信からリダイレクトまで 1501ms で送信基準の窓(1500ms)を外れるため、到着基準で数える必要がある
    t.sync.route("before", "/dashboard", true);
    for (let i = 0; i < 100; i++) {
      const pane = i % 2 === 0 ? "after" : "before";
      t.advance(600);
      t.sync.route(pane, pane === "after" ? "/dashboard" : "/login", true);
      t.advance(901);
      t.sync.route(pane, pane === "after" ? "/login" : "/dashboard", true);
    }
    expect(navigations()).toBeLessThanOrEqual(5);
  });

  it("読込 1600ms 後に到着し、さらに 901ms 後にリダイレクトする /dashboard ↔ /login 交互往復 100 回が 5 回以下で止まる", () => {
    // 送信からリダイレクトまで 2501ms で送信基準の無通信(> 2500ms)が成立してしまうため、
    // 到着時刻からも無通信を数える必要がある
    t.sync.route("before", "/dashboard", true);
    for (let i = 0; i < 100; i++) {
      const pane = i % 2 === 0 ? "after" : "before";
      t.advance(1600);
      t.sync.route(pane, pane === "after" ? "/dashboard" : "/login", true);
      t.advance(901);
      t.sync.route(pane, pane === "after" ? "/login" : "/dashboard", true);
    }
    expect(navigations()).toBeLessThanOrEqual(5);
  });

  it("読込 1600ms 後に /loading を経由し、600ms 後に指示先へ到着、さらに 901ms 後にリダイレクトする /dashboard ↔ /login 交互往復 100 回が 5 回以下で止まる", () => {
    // 中間パスの通知だけを到着とみなすと、本来の到着から 901ms 後の返送が到着基準の窓を外れ、
    // 送信基準でも無通信(> 2500ms)になるため、追従中の通知はすべて到着時刻として記録する必要がある
    t.sync.route("before", "/dashboard", true);
    for (let i = 0; i < 100; i++) {
      const pane = i % 2 === 0 ? "after" : "before";
      t.advance(1600);
      t.sync.route(pane, "/loading", true);
      t.advance(600);
      t.sync.route(pane, pane === "after" ? "/dashboard" : "/login", true);
      t.advance(901);
      t.sync.route(pane, pane === "after" ? "/login" : "/dashboard", true);
    }
    expect(navigations()).toBeLessThanOrEqual(5);
  });

  it("読込 1600ms 後に /loading を経由し、800ms 後に指示先へ到着、さらに 901ms 後にリダイレクトする /dashboard ↔ /login 交互往復 100 回が 5 回以下で止まる", () => {
    // 中間パスから FOLLOW_SETTLE_MS(800ms)後の到着は追従期限切れとして扱われるため、
    // そこでも到着時刻を記録しないと 901ms 後の返送が跳ね返りとして数えられない
    t.sync.route("before", "/dashboard", true);
    for (let i = 0; i < 100; i++) {
      const pane = i % 2 === 0 ? "after" : "before";
      t.advance(1600);
      t.sync.route(pane, "/loading", true);
      t.advance(800);
      t.sync.route(pane, pane === "after" ? "/dashboard" : "/login", true);
      t.advance(901);
      t.sync.route(pane, pane === "after" ? "/login" : "/dashboard", true);
    }
    expect(navigations()).toBeLessThanOrEqual(5);
  });

  it("読込 100ms 後に到着し、さらに 1501ms 後にリダイレクトする /dashboard ↔ /login 交互往復 100 回が 5 回以下で止まる", () => {
    // 到着から 1501ms は無通信(> 2500ms)でも跳ね返り(旧 1500ms 以内)でもない隙間に落ちていたため、
    // 跳ね返りの窓を無通信の窓と同じ 2500ms にそろえて隙間をなくす
    t.sync.route("before", "/dashboard", true);
    for (let i = 0; i < 100; i++) {
      const pane = i % 2 === 0 ? "after" : "before";
      t.advance(100);
      t.sync.route(pane, pane === "after" ? "/dashboard" : "/login", true);
      t.advance(1501);
      t.sync.route(pane, pane === "after" ? "/login" : "/dashboard", true);
    }
    expect(navigations()).toBeLessThanOrEqual(5);
  });

  it("ユーザー操作のペース(3 秒ごと)で両ペインを交互に操作する 10 往復はすべて同期する", () => {
    for (let i = 0; i < 20; i++) {
      t.advance(3000);
      const from = i % 2 === 0 ? "before" : "after";
      const to = from === "before" ? "after" : "before";
      const path = `/page-${i}`;
      t.sync.route(from, path, true);
      // 追従先が到着する
      t.advance(200);
      t.sync.route(to, path, true);
    }
    expect(navigations()).toBe(20);
    expect(t.after.navigate.mock.calls).toEqual(
      Array.from({ length: 10 }, (_, k) => [`/page-${k * 2}`])
    );
    expect(t.before.navigate.mock.calls).toEqual(
      Array.from({ length: 10 }, (_, k) => [`/page-${k * 2 + 1}`])
    );
  });

  it("連続した同期で止まっても、窓(2.5 秒)を超えて空ければ再び同期する", () => {
    redirectBurst();
    const stopped = t.after.navigate.mock.calls.length;
    t.advance(LOOP_BURST_WINDOW_MS + 1);
    t.sync.route("before", "/settings", true);
    expect(t.after.navigate.mock.calls.length).toBe(stopped + 1);
    expect(t.after.navigate).toHaveBeenLastCalledWith("/settings");
  });

  it("片方のペインで同じ 2 ページを行き来しても打ち切らない", () => {
    for (let i = 0; i < 10; i++) {
      const path = i % 2 === 0 ? "/a" : "/b";
      t.sync.route("before", path, true);
      t.sync.route("after", path, true);
      t.advance(FOLLOW_SETTLE_MS);
    }
    expect(t.after.navigate).toHaveBeenCalledTimes(10);
    expect(t.before.navigate).not.toHaveBeenCalled();
  });

  it("同期 OFF では適用しない", () => {
    t.sync.route("before", "/settings", false);
    expect(t.after.navigate).not.toHaveBeenCalled();
  });

  it("同じパスの再通知(再読込)では相手を動かさない", () => {
    t.sync.route("after", "/other", false);
    t.sync.route("after", "/other", true);
    expect(t.before.navigate).not.toHaveBeenCalled();
  });

  it("パスバー移動の直後は到着やリダイレクトを互いに伝えない", () => {
    t.sync.expect("/admin");
    t.sync.route("before", "/login", true);
    t.sync.route("after", "/admin", true);
    expect(t.before.navigate).not.toHaveBeenCalled();
    expect(t.after.navigate).not.toHaveBeenCalled();
  });
});

describe("createPreviewSync: スクロール", () => {
  it("相手へ適用し、適用した側からの通知は一定時間無視する", () => {
    const t = setup();
    t.sync.scroll("before", { x: 0, y: 100 }, true);
    expect(t.after.scrollTo).toHaveBeenCalledWith({ x: 0, y: 100 });

    t.sync.scroll("after", { x: 0, y: 90 }, true);
    expect(t.before.scrollTo).not.toHaveBeenCalled();

    t.advance(SCROLL_ECHO_MS);
    t.sync.scroll("after", { x: 0, y: 200 }, true);
    expect(t.before.scrollTo).toHaveBeenCalledWith({ x: 0, y: 200 });
  });

  it("同期 OFF では適用しない", () => {
    const t = setup();
    t.sync.scroll("before", { x: 0, y: 100 }, false);
    expect(t.after.scrollTo).not.toHaveBeenCalled();
  });
});
