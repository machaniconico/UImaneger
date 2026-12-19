import { PreviewPane, type PreviewProps } from "./PreviewPane.tsx";

export function BeforePreview(
  props: PreviewProps & Required<Pick<PreviewProps, "selectMode" | "onSelect">>
) {
  return <PreviewPane {...props} pane="before" />;
}
