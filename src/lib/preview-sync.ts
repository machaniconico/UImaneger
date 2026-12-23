/**
 * Before / After プレビューのルート・スクロール同期。
 * 片方の変化をもう片方へ適用すると、その適用結果がまた通知されて戻ってくるため、
 * ここで往復(無限ループ)を止める。React の state を介さないので再描画は起きない。
 */

export type PaneId = "before" | "after";

export interface ScrollPosition {
  x: number;
  y: number;
}

/** 同期先ペインへ指示を送る口 */
export interface PreviewPeer {
  selectPath: (domPath: string) => void;
  highlight: (domPath: string) => void;
  navigate: (path: string) => void;
  scrollTo: (position: ScrollPosition) => void;
}

/** 追従させたペインの最初の通知(到着)を待つ上限。dev server の初回コンパイルを見込む */
export const FOLLOW_TIMEOUT_MS = 30_000;
/** 指示と違うパスに着いた(リダイレクトされた)後、続くリダイレクトも送り返さない時間 */
export const FOLLOW_SETTLE_MS = 800;
/** スクロールを適用したペインからの通知を無視する時間 */
export const SCROLL_ECHO_MS = 150;
/**
 * この時間内(境界を含む)に LOOP_BURST_MAX 回を超えて同期で移動させたらループとみなす(パスと向きは問わない)。
 * 500ms 間隔の往復でも 5 回目の判定で最初の送信が窓に残るよう、2 秒より広くしている
 */
export const LOOP_BURST_WINDOW_MS = 2_500;
export const LOOP_BURST_MAX = 4;
/**
 * 同期で移動させたペインから、送信またはその到着からこの時間内(境界を含む)に相手への同期が返ってきたら
 * 跳ね返り(往復)とみなす。到着基準も見るのは、読込に時間がかかり送信基準では窓を外れるリダイレクト
 * (読込 600ms + 到着後 901ms など)も拾うため。
 * 往復が窓を埋めない間隔(626ms・1000ms など)で続くリダイレクトの押し合いを止めるため、回数を連続で数える。
 * LOOP_BURST_WINDOW_MS と同じ値にそろえる。短いと「無通信(> 窓)でも跳ね返り(<= この値)でもない」隙間ができ、
 * その間隔(読込 100ms + 到着後 1501ms など)の往復が止まらない
 */
export const PING_PONG_ECHO_MS = LOOP_BURST_WINDOW_MS;
/** 跳ね返りがこの回数連続したらループとみなして止める */
export const PING_PONG_MAX = 4;

const otherPane = (pane: PaneId): PaneId => (pane === "before" ? "after" : "before");

export function createPreviewSync(
  getPeer: (pane: PaneId) => Pick<PreviewPeer, "navigate" | "scrollTo"> | null,
  now: () => number = Date.now
) {
  let paths: Record<PaneId, string | null> = { before: null, after: null };
  // bySync: 自動同期で送った移動の追従か(パスバーからの開き直しは false)
  type Following = { target: string; arrived: boolean; until: number; bySync: boolean };
  let following: Record<PaneId, Following | null> = { before: null, after: null };
  let scrollMutedUntil: Record<PaneId, number> = { before: 0, after: 0 };
  // 同期で移動させた時刻。ループと判定したら、同期を試みる通知が
  // LOOP_BURST_WINDOW_MS を超えて途切れるまで止めたままにする(ユーザー操作のペースなら解除)
  let sent: number[] = [];
  let blocked = false;
  let lastAttempt = 0;
  // 各ペインへ最後に同期で移動を送った時刻と、跳ね返りの連続回数
  let lastSentTo: Record<PaneId, number> = { before: -Infinity, after: -Infinity };
  // 自動同期で移動させたペインが追従中に最後に通知してきた(中間パスまたは指示先に到着した)時刻
  let arrivedAt: Record<PaneId, number> = { before: -Infinity, after: -Infinity };
  // いずれかのペインが最後に到着した時刻(同期による到着と、相手と同じパスへの到着)。無通信判定に使う
  let lastArrivedAt = -Infinity;
  let pingPong = 0;
  const awaitArrival = (target: string, bySync: boolean): Following => ({
    target,
    arrived: false,
    until: now() + FOLLOW_TIMEOUT_MS,
    bySync,
  });

  return {
    /** ペイン内でルートが変わった(読込直後の通知を含む) */
    route(from: PaneId, path: string, enabled: boolean): void {
      const previous = paths[from];
      paths[from] = path;
      const time = now();
      const follow = following[from];
      if (follow && time < follow.until) {
        if (follow.bySync) {
          arrivedAt[from] = time;
          lastArrivedAt = time;
        }
        // 指示どおりのパスに着けば追従は完了。ここで待ち時間を残すと、
        // 直後にこのペインで行った操作が相手へ伝わらなくなる
        if (path === follow.target) {
          following[from] = null;
        } else if (!follow.arrived) {
          // 最初の通知が別のパスならリダイレクトなので送り返さない
          follow.arrived = true;
          follow.until = time + FOLLOW_SETTLE_MS;
        }
        return;
      }
      following[from] = null;
      // 同じパスの再通知(再読込など)は移動ではない
      if (!enabled || previous === path) return;
      const to = otherPane(from);
      if (paths[to] === path) {
        // 追従期限(中間パスからの FOLLOW_SETTLE_MS)を過ぎて指示先に着いた場合もここで到着として記録する。
        // arrivedAt を更新しないと、この到着から 901ms 後のリダイレクトが跳ね返りとして数えられない
        arrivedAt[from] = time;
        lastArrivedAt = time;
        return;
      }
      // 遅れて実行されるリダイレクトは両ペイン間を往復し得る(毎回違うパスのこともある)ので、
      // 短時間に続く同期を打ち切る。無通信は最後の送信だけでなく最後の到着からも数える
      // (読込 1600ms + 到着後 901ms のように送信基準では窓を外れる往復で、連続回数がリセットされないように)
      const lastActivity = Math.max(lastAttempt, lastArrivedAt);
      const quiet = time - lastActivity > LOOP_BURST_WINDOW_MS;
      lastAttempt = time;
      if (blocked && !quiet) return;
      blocked = false;
      // 同期で動かしたペインからすぐ返ってきた通知だけを連続で数え、それ以外や無通信で数え直す
      const echo =
        !quiet &&
        (time - lastSentTo[from] <= PING_PONG_ECHO_MS || time - arrivedAt[from] <= PING_PONG_ECHO_MS);
      pingPong = echo ? pingPong + 1 : 0;
      if (pingPong >= PING_PONG_MAX) {
        blocked = true;
        return;
      }
      sent = sent.filter((at) => time - at <= LOOP_BURST_WINDOW_MS);
      if (sent.length >= LOOP_BURST_MAX) {
        blocked = true;
        return;
      }
      const peer = getPeer(to);
      if (!peer) return;
      sent.push(time);
      lastSentTo[to] = time;
      following[to] = awaitArrival(path, true);
      paths[to] = path;
      peer.navigate(path);
    },

    /** ペイン内でスクロールした */
    scroll(from: PaneId, position: ScrollPosition, enabled: boolean): void {
      if (!enabled) return;
      const time = now();
      if (time < scrollMutedUntil[from]) return;
      const to = otherPane(from);
      const peer = getPeer(to);
      if (!peer) return;
      scrollMutedUntil[to] = time + SCROLL_ECHO_MS;
      peer.scrollTo(position);
    },

    /** パスバーから両ペインを同じパスで開き直す。到着(やリダイレクト)は互いに伝えない */
    expect(path: string): void {
      paths = { before: path, after: path };
      following = { before: awaitArrival(path, false), after: awaitArrival(path, false) };
      sent = [];
      blocked = false;
      lastSentTo = { before: -Infinity, after: -Infinity };
      arrivedAt = { before: -Infinity, after: -Infinity };
      lastArrivedAt = -Infinity;
      pingPong = 0;
    },

    reset(): void {
      paths = { before: null, after: null };
      following = { before: null, after: null };
      scrollMutedUntil = { before: 0, after: 0 };
      sent = [];
      blocked = false;
      lastSentTo = { before: -Infinity, after: -Infinity };
      arrivedAt = { before: -Infinity, after: -Infinity };
      lastArrivedAt = -Infinity;
      pingPong = 0;
    },
  };
}
