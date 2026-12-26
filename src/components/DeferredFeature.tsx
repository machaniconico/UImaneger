import { Component, Suspense, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  onDismiss?: () => void;
}

export class DeferredFeature extends Component<Props> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  // The dialog handles its own keyboard events after the chunk mounts.
  private handleKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        document.querySelector("dialog[open], [role=alertdialog]")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      this.props.onDismiss?.();
    }
    if (!this.state.failed || event.key === "Escape") event.stopPropagation();
  };

  componentDidMount() {
    if (this.props.onDismiss) document.addEventListener("keydown", this.handleKeyDown, true);
  }

  componentWillUnmount() {
    document.removeEventListener("keydown", this.handleKeyDown, true);
  }

  render() {
    if (this.state.failed) {
      return (
        <div role="alert" className="fixed inset-x-3 bottom-3 z-50 mx-auto flex max-w-lg items-center justify-between gap-3 rounded border border-red-800 bg-red-950 p-3 text-sm text-red-200">
          <span>読み込めませんでした。ページを再読み込みしてください。</span>
          {this.props.onDismiss && (
            <button type="button" className="uim-chip" onClick={this.props.onDismiss}>閉じる</button>
          )}
        </div>
      );
    }
    return <Suspense fallback={null}>{this.props.children}</Suspense>;
  }
}
