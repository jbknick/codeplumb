import { Target01Icon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useRef } from "react";
import { GlassButton, GlassDivider } from "../components/GlassSurface.tsx";
import { useRefresh } from "../refresh.ts";
import { useStore } from "../store.tsx";
import { estimateStore, usePlanLayer } from "./estimateStore.ts";
import { viewFilters } from "./planModel.ts";
import { Icon } from "./TeamBits.tsx";
import { teamStore, useTeam } from "./teamStore.ts";
import "./team.css";

/** The Plan toggle's id: closing the panel hands focus back to it. */
export const PLAN_TOGGLE_ID = "plan-layer-toggle";

/** Switches the layer off and takes the chosen estimate out of the link. */
export function useClosePlan(): () => void {
  const { state, navigate } = useStore();
  const { filters } = state.route;
  return useCallback(() => {
    estimateStore.setOn(false);
    if (filters.plan !== undefined) navigate({ filters: viewFilters(filters) });
  }, [filters, navigate]);
}

/**
 * The `Plan` switch in the project map's toolbar. A link with `plan=<plan_id>` turns it on. The Plan and Team layers
 * share the right side of the map, so turning one on turns the other off.
 */
export function PlanLayerToggle() {
  const { list, on } = usePlanLayer();
  const team = useTeam();
  const { state } = useStore();
  const { generation } = useRefresh();
  const chosen = state.route.filters.plan;
  const close = useClosePlan();
  const closeRef = useRef(close);
  closeRef.current = close;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `generation` only triggers a new read
  useEffect(() => {
    void estimateStore.load();
  }, [generation, chosen]);
  useEffect(() => {
    if (chosen === undefined) return;
    teamStore.setOn(false);
    estimateStore.setOn(true);
  }, [chosen]);
  useEffect(() => {
    if (team.on && estimateStore.get().on) closeRef.current();
  }, [team.on]);
  if (list === null) return null;
  return (
    <>
      <GlassButton
        id={PLAN_TOGGLE_ID}
        state={on ? "applied" : "default"}
        className="team-toggle"
        aria-pressed={on}
        title="Show the planned area of a change on the map"
        data-testid="plan-toggle"
        onClick={() => {
          if (on) return close();
          teamStore.setOn(false);
          estimateStore.setOn(true);
          void estimateStore.load();
        }}
      >
        <Icon icon={Target01Icon} size={14} />
        Plan
      </GlassButton>
      <GlassDivider />
    </>
  );
}
