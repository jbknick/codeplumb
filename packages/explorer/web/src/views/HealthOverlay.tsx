// What "Color by" draws over the project map besides the box colors: a value badge per workspace and the legend.
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { HEALTH_CHOICES, type HealthModel, STEP_MIX } from "../health.ts";
import "./health.css";

const EASE_OUT = [0.23, 1, 0.32, 1] as const;

export interface HealthOverlayProps {
  model: HealthModel | null;
  /** The canvas places each badge on its box every frame; null when the badge goes. */
  register?: (id: string, el: HTMLElement | null) => void;
}

export function HealthOverlay({ model, register }: HealthOverlayProps) {
  const reduced = useReducedMotion() ?? false;
  const badgeFade = { duration: reduced ? 0 : 0.15, ease: EASE_OUT };
  const legendMove = { duration: reduced ? 0 : 0.18, ease: EASE_OUT };
  const choice = model ? HEALTH_CHOICES[model.choice] : null;
  // No workspace box colored (a review layer, the Repos level): no list and no legend.
  const colored = model && model.areas.length > 0 ? model : null;
  return (
    <>
      <AnimatePresence>
        {colored && (
          <motion.ul
            key="badges"
            className="health-badges"
            aria-label="Health values"
            exit={{ opacity: 0 }}
            transition={badgeFade}
          >
            <AnimatePresence>
              {colored.areas.map((a) => (
                // The outer item is placed by the canvas; the inner one fades.
                <motion.li
                  key={a.id}
                  ref={(el: HTMLLIElement | null) => register?.(a.id, el)}
                  className="health-badge-at"
                  data-area={a.id}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={badgeFade}
                >
                  <span className="health-badge">
                    <span className="sr-only">
                      {a.name}, {choice?.word}{" "}
                    </span>
                    {a.text}
                  </span>
                </motion.li>
              ))}
            </AnimatePresence>
          </motion.ul>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {colored && choice && (
          <motion.aside
            key="legend"
            className="health-legend"
            aria-label={`${choice.label} legend`}
            initial={{ opacity: 0, y: reduced ? 0 : 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: reduced ? 0 : 8 }}
            transition={legendMove}
          >
            <h3>{choice.label}</h3>
            <ol>
              {STEP_MIX.map((mix, step) => (
                <li key={mix}>
                  <span
                    className="health-swatch"
                    style={{ background: `color-mix(in srgb, var(--accent) ${mix * 100}%, var(--surface))` }}
                    aria-hidden="true"
                  />
                  {colored.ranges[step] ?? (
                    <>
                      <span aria-hidden="true">–</span>
                      <span className="sr-only">no workspaces</span>
                    </>
                  )}
                </li>
              ))}
            </ol>
            {colored.allEqual && <p>All values are equal.</p>}
          </motion.aside>
        )}
      </AnimatePresence>
    </>
  );
}
