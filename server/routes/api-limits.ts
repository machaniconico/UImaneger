/** 直接指定・提案生成で読み込む 1 ファイルの上限(超えたら読まずに拒否)。 */
export const MAX_EDIT_FILE_BYTES = 2 * 1024 * 1024;

// メモリ上ストア(proposal・undo/redo・history)の合計バイト上限。超えたら古いものから捨てる。
const STORE_MAX_BYTES = 64 * 1024 * 1024;
// テスト用に上限を差し替えられるようにする(本番は既定値のまま)。
export const __limits = { storeMaxBytes: STORE_MAX_BYTES, gitDiffMaxOutputBytes: 512 * 1024, gitMaxBuffer: 8 * 1024 * 1024 };
