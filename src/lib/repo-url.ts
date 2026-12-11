/** 入力がローカルパスではなく Git リポジトリ URL か(URL なら clone する) */
export const isRepoUrl = (v: string): boolean =>
  /^(https?:\/\/|ssh:\/\/|git:\/\/|git@)/i.test(v.trim());
