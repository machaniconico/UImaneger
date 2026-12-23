import { useCallback, useRef } from "react";

/** パスバーからの移動要求。nonce を進めると同じパスでも開き直す */
export interface PreviewNavigation {
  path: string;
  nonce: number;
}

export const INITIAL_NAVIGATION: PreviewNavigation = { path: "/", nonce: 0 };

/**
 * iframe の src に使うパスを決める。
 * src は iframe を作り直すとき(reloadToken か nonce が変わる)にだけ更新する。
 * iframe 内の移動を src に反映すると、移動のたびに再読込してしまうため。
 * 作り直すときは、直近に通知されたパスから再開する。
 */
export function useFramePath(navigation: PreviewNavigation, reloadToken: string) {
  const currentRef = useRef(navigation.path);
  const nonceRef = useRef(navigation.nonce);
  if (nonceRef.current !== navigation.nonce) {
    nonceRef.current = navigation.nonce;
    currentRef.current = navigation.path;
  }
  const frameKey = `${reloadToken}:${navigation.nonce}`;
  const srcRef = useRef({ key: frameKey, path: currentRef.current });
  if (srcRef.current.key !== frameKey) {
    srcRef.current = { key: frameKey, path: currentRef.current };
  }
  const trackPath = useCallback((path: string) => {
    currentRef.current = path;
  }, []);
  return { frameKey, framePath: srcRef.current.path, currentPath: currentRef.current, trackPath };
}
