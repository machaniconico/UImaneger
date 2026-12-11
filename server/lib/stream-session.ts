import type {
  StreamFrame,
  StreamPreviewAdapter,
  StreamStatus,
} from "./preview-adapter.ts";
import type { UiDescriptor } from "./types.ts";

let activeAdapter: StreamPreviewAdapter | null = null;
let streamLock: Promise<unknown> = Promise.resolve();

function withStreamLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = streamLock.then(fn, fn);
  streamLock = run.then(
    () => {},
    () => {}
  );
  return run as Promise<T>;
}

export function getStreamStatus(): StreamStatus {
  if (!activeAdapter) return { connected: false };
  return {
    connected: true,
    kind: activeAdapter.kind,
    label: activeAdapter.label,
  };
}

export function connectStreamAdapter(
  adapter: StreamPreviewAdapter
): Promise<StreamStatus> {
  return withStreamLock(async () => {
    if (activeAdapter) {
      const prev = activeAdapter;
      activeAdapter = null;
      await prev.disconnect().catch(() => {});
    }
    await adapter.connect();
    activeAdapter = adapter;
    return getStreamStatus();
  });
}

export function disconnectStreamAdapter(): Promise<void> {
  return withStreamLock(async () => {
    if (!activeAdapter) return;
    const prev = activeAdapter;
    activeAdapter = null;
    await prev.disconnect().catch(() => {});
  });
}

export async function captureStreamFrame(): Promise<StreamFrame> {
  const adapter = activeAdapter;
  if (!adapter) {
    throw new Error("ストリームプレビューが接続されていません。");
  }
  return adapter.captureFrame();
}

export async function hitTestStream(
  x: number,
  y: number
): Promise<UiDescriptor | null> {
  const adapter = activeAdapter;
  if (!adapter) {
    throw new Error("ストリームプレビューが接続されていません。");
  }
  return adapter.hitTest(x, y);
}
