import { PreviewPane, type PreviewProps } from "./PreviewPane.tsx";

export { LOAD_TIMEOUT_MS } from "./PreviewPane.tsx";

export function AfterPreview(props: PreviewProps) {
  return <PreviewPane {...props} pane="after" />;
}
