// The motion of the Team layer's collision pins on the project map: each pin fades and scales in over 180 ms, 20 ms
// after the one before, and the pins of a picked change set's own collisions pulse once (scale 1, 1.22, 1 over 300 ms,
// never a loop). With reduced motion the pins are there at once and do not pulse.
import { useMemo, useRef } from "react";
import type { CollisionPinMark } from "./mapDraw.ts";

export const PIN_FADE_MS = 180;
export const PIN_STAGGER_MS = 20;
export const PIN_PULSE_MS = 300;
/** The pulse starts a moment after the pick, once the rings have begun to draw. */
const PULSE_DELAY_MS = 100;
const PULSE_PEAK = 0.22;

export interface CollisionPinsEnv {
  pins: CollisionPinMark[];
  progress(index: number): number;
  pulse(index: number): number;
  /** True while any pin is still coming in or pulsing. */
  animating(): boolean;
}

const reducedMotion = (): boolean =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The pins' draw environment. `marks` must be memoized by the caller: a new array is a new set of pins. `pickKey` is the
 * picked change set's id (or null); when it changes to a change set, its own pins pulse once and the others stay.
 */
export function useCollisionPins(
  on: boolean,
  marks: CollisionPinMark[],
  pickKey: string | null,
): CollisionPinsEnv | null {
  const appear = useRef(new Map<number, number>());
  const pulseAt = useRef<number | null>(null);
  const lastPick = useRef<string | null>(null);
  return useMemo(() => {
    if (!on || marks.length === 0) {
      appear.current.clear();
      pulseAt.current = null;
      lastPick.current = pickKey;
      return null;
    }
    const reduce = reducedMotion();
    const now = performance.now();
    const index = new Set(marks.map((m) => m.index));
    for (const i of [...appear.current.keys()]) if (!index.has(i)) appear.current.delete(i);
    let n = 0;
    for (const m of marks)
      if (!appear.current.has(m.index))
        appear.current.set(m.index, now + (reduce ? -PIN_FADE_MS : n++ * PIN_STAGGER_MS));
    if (pickKey !== lastPick.current) {
      lastPick.current = pickKey;
      pulseAt.current = pickKey === null || reduce ? null : now + PULSE_DELAY_MS;
    }
    const progress = (i: number): number => {
      if (reduce) return 1;
      const at = appear.current.get(i) ?? 0;
      return Math.min(1, Math.max(0, (performance.now() - at) / PIN_FADE_MS));
    };
    // Only the pins of the picked change set's own collisions pulse.
    const pulsing = new Set(
      pickKey === null ? [] : marks.filter((m) => m.sets.includes(pickKey)).map((m) => m.index),
    );
    const pulse = (i: number): number => {
      const at = pulseAt.current;
      if (at === null || !pulsing.has(i)) return 1;
      const t = performance.now() - at;
      return t <= 0 || t >= PIN_PULSE_MS ? 1 : 1 + PULSE_PEAK * Math.sin((Math.PI * t) / PIN_PULSE_MS);
    };
    const animating = (): boolean => {
      const at = pulseAt.current;
      return (
        marks.some((m) => progress(m.index) < 1) || (at !== null && performance.now() < at + PIN_PULSE_MS)
      );
    };
    return { pins: marks, progress, pulse, animating };
  }, [on, marks, pickKey]);
}
