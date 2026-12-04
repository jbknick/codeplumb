import { Alert02Icon, ArrowDown01Icon, Loading03Icon, MenuSquareIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useRef, useState } from "react";
import { useCanvasControls } from "../canvasControls.tsx";
import { StaleMarker } from "./CommandBar.tsx";
import { GlassButton, GlassDivider, GlassSurface } from "./GlassSurface.tsx";

interface Props {
  shownNodes: number;
  shownEdges: number;
  loading: boolean;
  error: string | null;
}

/**
 * Floating bottom-left Liquid Glass Viewport Bar (`40px` height, `20px` radius):
 * Graph | List renderer segmented control, Key popover trigger (opens upward), live shown counts,
 * and inline loading/error/stale indicators.
 */
export function ViewportBar({ shownNodes, shownEdges, loading, error }: Props) {
  const { renderer, camera, overlayLegend } = useCanvasControls();
  const [keyOpen, setKeyOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLElement>(null);
  const hasLegend = Boolean(camera?.legend || overlayLegend);

  // Automatically fold the Key popover when the canvas zooms past fit (just as MapKey used to fold).
  const foldKey = camera?.foldKey ?? false;
  const wasFolded = useRef(foldKey);
  useEffect(() => {
    if (foldKey && !wasFolded.current) setKeyOpen(false);
    wasFolded.current = foldKey;
  }, [foldKey]);

  // Close Key popover when legend disappears, on Escape, or on outside pointerdown.
  useEffect(() => {
    if (!hasLegend) setKeyOpen(false);
  }, [hasLegend]);

  useEffect(() => {
    if (!keyOpen) return;
    const onDown = (e: PointerEvent) => {
      if (
        e.target instanceof Node &&
        !anchorRef.current?.contains(e.target) &&
        !popoverRef.current?.contains(e.target)
      ) {
        setKeyOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setKeyOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [keyOpen]);

  return (
    <>
      <GlassSurface
        as="footer"
        variant="bar"
        className="bar-bl"
        aria-label="Viewport status"
        data-testid="viewport-bar"
      >
        {renderer && (
          <>
            <fieldset className="vp-mode" aria-label="Renderer">
              <GlassButton
                state={renderer.mode === "graph" ? "selected" : "default"}
                aria-pressed={renderer.mode === "graph"}
                disabled={!renderer.canGraph}
                title={renderer.canGraph ? undefined : "Canvas drawing is not available in this browser"}
                onClick={() => renderer.setMode("graph")}
              >
                Graph
              </GlassButton>
              <GlassButton
                state={renderer.mode === "list" ? "selected" : "default"}
                aria-pressed={renderer.mode === "list"}
                onClick={() => renderer.setMode("list")}
              >
                List
              </GlassButton>
            </fieldset>
            <GlassDivider />
          </>
        )}

        {hasLegend && (
          <>
            <div className="key-popover-anchor" ref={anchorRef}>
              <GlassButton
                state={keyOpen ? "applied" : "default"}
                aria-expanded={keyOpen}
                aria-controls="viewport-key-popover"
                data-testid="key-toggle"
                onClick={() => setKeyOpen((v) => !v)}
              >
                <HugeiconsIcon icon={MenuSquareIcon} size={14} aria-hidden="true" />
                <span>Key</span>
                <HugeiconsIcon icon={ArrowDown01Icon} size={12} aria-hidden="true" />
              </GlassButton>
            </div>
            <GlassDivider />
          </>
        )}

        <span className="vp-counts">
          <span>{shownNodes.toLocaleString("en-US")} nodes</span>
          <span className="idx-dot" aria-hidden="true">
            ·
          </span>
          <span>{shownEdges.toLocaleString("en-US")} edges</span>
        </span>

        {(error || loading || camera?.status) && (
          <span className="vp-status" aria-live="polite">
            {error && (
              <span className="status-error">
                <HugeiconsIcon icon={Alert02Icon} size={14} aria-hidden="true" />
                View failed: {error}
              </span>
            )}
            {loading && !error && (
              <span className="status-loading">
                <HugeiconsIcon
                  icon={Loading03Icon}
                  size={14}
                  aria-hidden="true"
                  className="animate-spin motion-reduce:animate-none"
                />
                Loading…
              </span>
            )}
            {!error && !loading && camera?.status && <span className="tabular">{camera.status}</span>}
          </span>
        )}

        <StaleMarker />
      </GlassSurface>

      {hasLegend && keyOpen && (
        <GlassSurface
          ref={popoverRef}
          variant="panel"
          id="viewport-key-popover"
          className="key-popover"
          role="region"
          aria-label="Map key"
          data-testid="key-popover"
        >
          {overlayLegend}
          {camera?.legend}
        </GlassSurface>
      )}
    </>
  );
}
