import { type ComponentProps, type ComponentPropsWithRef, forwardRef } from "react";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";

type GlassTag = "div" | "nav" | "aside" | "header" | "footer" | "section";

export type GlassSurfaceProps<T extends GlassTag = "div"> = {
  as?: T;
  /** `panel`: 24px-radius multi-section floating sheet; `bar`: 40px single-row floating HUD pill (20px radius, 4px pad). */
  variant?: "panel" | "bar";
} & ComponentPropsWithRef<T>;

/**
 * Shared iOS Liquid Glass material (blur + saturation over the live canvas, masked 1px specular rim,
 * hairline drop shadow, and opaque fallback under `prefers-reduced-transparency: reduce`).
 */
export const GlassSurface = forwardRef<HTMLElement, GlassSurfaceProps<GlassTag>>(function GlassSurface(
  { as = "div", variant = "panel", className, ...props },
  ref,
) {
  const Tag = as as "div";
  return (
    <Tag
      ref={ref as React.Ref<HTMLDivElement>}
      data-glass={variant}
      className={cn("glass", variant === "bar" ? "glass--bar" : "glass--panel", className)}
      {...(props as ComponentPropsWithRef<"div">)}
    />
  );
});

export type GlassButtonProps = Omit<ComponentProps<typeof Button>, "variant" | "size"> & {
  /** Strictly two active state semantics: `selected` (raised thumb + plum) or `applied` (plum tint + hairline). */
  state?: "default" | "selected" | "applied";
  /** Square 32x32 icon-only cell inside a 40px bar. */
  iconOnly?: boolean;
};

/**
 * Shared 32px cell button for all floating 40px Liquid Glass HUD bars, built on the shadcn/Base UI `Button`.
 */
export function GlassButton({ state = "default", iconOnly = false, className, ...props }: GlassButtonProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn(
        "bar-cell",
        iconOnly && "bar-cell--icon",
        state === "selected" && "is-selected",
        state === "applied" && "is-applied",
        className,
      )}
      {...props}
    />
  );
}

/** Vertical 1px hairline separator between groups inside a 40px Liquid Glass bar. */
export function GlassDivider() {
  return <span className="bar-divider" aria-hidden="true" />;
}
