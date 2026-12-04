import { Add01Icon, ArrangeIcon, FullScreenIcon, MinusSignIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useCanvasControls } from "../canvasControls.tsx";
import { GlassButton, GlassDivider, GlassSurface } from "./GlassSurface.tsx";

/**
 * Floating bottom-right Liquid Glass Camera Bar (`40px` height, `20px` radius):
 * optional canvas-specific switch (e.g. Team layer toggle or Pause life), zoom −/+, Fit, and Re-layout.
 * Renders nothing when the active view has no pan/zoom camera (e.g. Duplicates or List mode).
 */
export function CameraBar() {
  const { camera } = useCanvasControls();
  if (!camera) return null;
  const hasZoom = Boolean(camera.zoomOut || camera.zoomIn);
  const hasFit = Boolean(camera.fit);
  const hasRelayout = Boolean(camera.relayout);
  const hasExtra = Boolean(camera.extra);
  if (!hasZoom && !hasFit && !hasRelayout && !hasExtra) return null;

  return (
    <GlassSurface
      variant="bar"
      className="bar-br"
      role="toolbar"
      aria-label="Graph controls"
      data-testid="camera-bar"
    >
      {hasExtra && camera.extra}
      {hasZoom && (
        <>
          {camera.zoomOut && (
            <GlassButton iconOnly onClick={camera.zoomOut} aria-label="Zoom out" title="Zoom out (−)">
              <HugeiconsIcon icon={MinusSignIcon} size={14} aria-hidden="true" />
            </GlassButton>
          )}
          {camera.zoomIn && (
            <GlassButton iconOnly onClick={camera.zoomIn} aria-label="Zoom in" title="Zoom in (+)">
              <HugeiconsIcon icon={Add01Icon} size={14} aria-hidden="true" />
            </GlassButton>
          )}
        </>
      )}
      {hasZoom && (hasFit || hasRelayout) && <GlassDivider />}
      {camera.fit && (
        <GlassButton onClick={camera.fit} title={camera.fitLabel ? camera.fitLabel : "Fit to view (0)"}>
          <HugeiconsIcon icon={FullScreenIcon} size={14} aria-hidden="true" />
          <span>{camera.fitLabel ?? "Fit"}</span>
        </GlassButton>
      )}
      {camera.relayout && (
        <GlassButton onClick={camera.relayout} title={camera.relayoutTitle ?? "Recompute the layout"}>
          <HugeiconsIcon icon={ArrangeIcon} size={14} aria-hidden="true" />
          <span>Re-layout</span>
        </GlassButton>
      )}
    </GlassSurface>
  );
}
