import type {
  CdpEmulationOptions,
  StreamInputAction,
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
    emulation: activeAdapter.getEmulation?.() ?? null,
    capabilities: activeAdapter.capabilities,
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

function connectedAdapter(): StreamPreviewAdapter {
  if (!activeAdapter) throw new Error("ストリームプレビューが接続されていません。");
  return activeAdapter;
}

export function setStreamEmulation(options: CdpEmulationOptions | null): Promise<StreamStatus> {
  return withStreamLock(async () => {
    const adapter = connectedAdapter();
    if (adapter.kind !== "cdp" || !adapter.setEmulation) {
      throw new Error("モバイルエミュレーションは CDP 接続でのみ利用できます。");
    }
    await adapter.setEmulation(options);
    return getStreamStatus();
  });
}

export function sendStreamInput(action: StreamInputAction): Promise<void> {
  return withStreamLock(async () => {
    const adapter = connectedAdapter();
    if (!adapter.sendInput) throw new Error("この接続先は画面操作に対応していません。");
    await adapter.sendInput(action);
  });
}

export function captureStreamFrame(): Promise<StreamFrame> {
  return withStreamLock(() => connectedAdapter().captureFrame());
}

export function hitTestStream(x: number, y: number): Promise<UiDescriptor | null> {
  return withStreamLock(() => connectedAdapter().hitTest(x, y));
}
