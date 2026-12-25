// プレビューを埋め込める親 origin。createApp が自身のポートから設定する
// (未設定ならプロキシが env と本番判定から導出する)。
let previewParentOriginList: readonly string[] | undefined;

export function setPreviewParentOrigins(origins: readonly string[]): void {
  previewParentOriginList = [...origins];
}

export function getPreviewParentOrigins(): readonly string[] | undefined {
  return previewParentOriginList;
}
