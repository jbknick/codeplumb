import { RefreshIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Component, type ErrorInfo, Fragment, type ReactNode } from "react";
import { Button } from "./ui/button.tsx";

interface Props {
  /**
   * A change in any of these (compared with Object.is: another view, other filters, newly loaded data) clears a
   * caught error and renders the children again.
   */
  resetKeys: readonly unknown[];
  children: ReactNode;
}

interface State {
  error: Error | null;
  /** The resetKeys of the last render. */
  keys: readonly unknown[];
  /** Bumped by "Try again" to remount the children from scratch. */
  attempt: number;
}

/**
 * Catches a crash in one view's canvas so the header, view tabs and side panels stay usable. The message is shown
 * as plain text; switching views or filters resets the boundary.
 */
export class ViewErrorBoundary extends Component<Props, State> {
  state: State = { error: null, keys: this.props.resetKeys, attempt: 0 };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    const same =
      props.resetKeys.length === state.keys.length &&
      props.resetKeys.every((k, i) => Object.is(k, state.keys[i]));
    return same ? null : { error: null, keys: props.resetKeys };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("CodePlumb view crashed", error, info.componentStack);
  }

  private retry = (): void => this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));

  render(): ReactNode {
    const { error, attempt } = this.state;
    if (!error) return <Fragment key={attempt}>{this.props.children}</Fragment>;
    return (
      <div className="empty-state" role="alert">
        <h2>This view crashed</h2>
        <p className="break-words font-mono text-sm">{error.message || error.name || "Unknown error"}</p>
        <p className="text-muted-foreground">
          The rest of the explorer still works: try again, change the view's options, or switch to another
          view.
        </p>
        <Button variant="outline" onClick={this.retry}>
          <HugeiconsIcon icon={RefreshIcon} size={14} aria-hidden="true" />
          Try again
        </Button>
      </div>
    );
  }
}
