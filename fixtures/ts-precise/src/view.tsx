import { load, Widget } from "./shapes";

declare global {
  namespace JSX {
    interface IntrinsicElements {
      div: { children?: unknown };
    }
  }
}

/** A component. */
export function Panel(props: { widget: Widget }) {
  return <div>{props.widget.size}</div>;
}

/** Renders a component, and uses `Promise<Widget>` from a `.ts` file. */
export function Page() {
  const pending: Promise<Widget> = load();
  void pending;
  return <Panel widget={new Widget(1)} />;
}
