"use client";

import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { cn } from "@/lib/utils";

/*
 * shadcn `tooltip` (base-nova style), adapted from https://ui.shadcn.com/r/styles/base-nova/tooltip.json. Differences:
 * - `sideOffset` is 6 (the registry's is 4), and the popup is `px-2.5 py-1 font-medium` (the registry's is `px-3 py-1.5`).
 * - The arrow keeps only the `top` and `bottom` side classes; the left and right ones are dropped, and so is the
 *   `kbd` handling (`has-data-[slot=kbd]`, `**:data-[slot=kbd]`), because nothing here puts a key in a tooltip.
 * - The registry's `tw-animate-css` classes (`animate-in`, `fade-in-0`, `zoom-in-95`, ...) are replaced by CSS
 *   transitions on Base UI's `data-starting-style` and `data-ending-style` attributes, because that plugin is not an
 *   approved dependency: 120 ms ease-out in with a 3 px rise, 80 ms linear out, and none under reduced motion.
 */

function TooltipProvider({ delay = 0, ...props }: TooltipPrimitive.Provider.Props) {
  return <TooltipPrimitive.Provider data-slot="tooltip-provider" delay={delay} {...props} />;
}

function Tooltip({ ...props }: TooltipPrimitive.Root.Props) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

function TooltipTrigger({ ...props }: TooltipPrimitive.Trigger.Props) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

function TooltipContent({
  className,
  side = "top",
  sideOffset = 6,
  align = "center",
  alignOffset = 0,
  children,
  ...props
}: TooltipPrimitive.Popup.Props &
  Pick<TooltipPrimitive.Positioner.Props, "align" | "alignOffset" | "side" | "sideOffset">) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        className="isolate z-50"
      >
        <TooltipPrimitive.Popup
          data-slot="tooltip-content"
          className={cn(
            "z-50 inline-flex w-fit max-w-xs origin-(--transform-origin) items-center gap-1.5 rounded-md bg-foreground px-2.5 py-1 text-xs font-medium text-background",
            "transition-[opacity,transform] duration-120 ease-out data-ending-style:duration-80 data-ending-style:ease-linear",
            "data-starting-style:translate-y-[3px] data-starting-style:opacity-0 data-ending-style:opacity-0",
            "motion-reduce:translate-y-0 motion-reduce:transition-none motion-reduce:duration-0",
            className,
          )}
          {...props}
        >
          {children}
          <TooltipPrimitive.Arrow className="z-50 size-2.5 translate-y-[calc(-50%-2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground data-[side=bottom]:top-1 data-[side=top]:-bottom-2.5" />
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };
