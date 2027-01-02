// The Plan layer's side panel (spec section 11): the chosen estimate's area grouped by file, its blast radius, and the
// edits. The user's edit is what is saved; any edit sets the estimate back to proposed until it is confirmed again.
import {
  Alert02Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  PlusSignIcon,
  Target01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import type { EstimateDetail, EstimateSummary } from "../api.ts";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../components/ui/collapsible.tsx";
import { NativeSelect } from "../components/ui/native-select.tsx";
import { useRefresh } from "../refresh.ts";
import { useStore } from "../store.tsx";
import { estimateStore, usePlanLayer } from "./estimateStore.ts";
import { PLAN_TOGGLE_ID, useClosePlan } from "./PlanLayerToggle.tsx";
import { isAreaId, MAX_AREA_NODES, missingName, planGroups, planSource } from "./planModel.ts";
import { Icon } from "./TeamBits.tsx";
import "./review.css";
import "./team.css";
import "./plan.css";

const EASE_OUT = [0.23, 1, 0.32, 1] as const;

const removeButtons = (panel: HTMLElement | null): HTMLButtonElement[] => [
  ...(panel?.querySelectorAll<HTMLButtonElement>("button[data-remove]") ?? []),
];

function Row({ row, calm, missing = false, onRemove }: RowProps) {
  return (
    <motion.li
      layout={!calm}
      className={missing ? "pl-node is-missing" : "pl-node"}
      data-testid={missing ? "plan-missing" : "plan-row"}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: calm ? 0 : 0.2, ease: EASE_OUT }}
    >
      <span className="pl-node-name" title={missing ? row.id : row.name}>
        {row.name}
      </span>
      {!missing && (
        <span className="pl-bar" aria-hidden="true">
          <i style={{ width: `${row.confidence * 100}%` }} />
        </span>
      )}
      <span className="pl-conf" title="Confidence">
        {missing ? "n/a" : row.confidence.toFixed(2)}
      </span>
      <Button
        variant="ghost"
        size="xs"
        data-remove={row.id}
        aria-label={`Remove ${row.name}`}
        onClick={() => onRemove(row.id)}
      >
        Remove
      </Button>
    </motion.li>
  );
}

interface RowProps {
  row: { id: string; name: string; confidence: number };
  calm: boolean;
  missing?: boolean;
  onRemove: (id: string) => void;
}

function Group({ label, count, open, calm, children }: GroupProps) {
  return (
    // A file whose last node was removed closes like its row does.
    <motion.div
      className="pl-group"
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: calm ? 0 : 0.2, ease: EASE_OUT }}
    >
      <Collapsible defaultOpen={open}>
        <CollapsibleTrigger className="pl-group-trigger">
          <Icon icon={ArrowRight01Icon} size={12} />
          <span className="pl-file" title={label}>
            {label}
          </span>
          <span className="pl-count">{count}</span>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul className="pl-nodes">{children}</ul>
        </CollapsibleContent>
      </Collapsible>
    </motion.div>
  );
}
interface GroupProps {
  label: string;
  count: number;
  open: boolean;
  calm: boolean;
  children: ReactNode;
}

function Picker({ list, chosen }: { list: EstimateSummary[]; chosen: string | undefined }) {
  const { state, navigate } = useStore();
  const { pending } = usePlanLayer();
  const known = list.some((e) => e.plan_id === chosen);
  return (
    <NativeSelect
      className="pl-picker"
      size="sm"
      aria-label="Estimate"
      // An edit still being saved belongs to the estimate on screen.
      disabled={pending > 0}
      value={known ? chosen : ""}
      onChange={(e) => navigate({ filters: { ...state.route.filters, plan: e.target.value } })}
    >
      {!known && <option value="">Choose an estimate</option>}
      {list.map((e) => (
        <option key={e.plan_id} value={e.plan_id}>
          {planSource(e.plan_id).name}
        </option>
      ))}
    </NativeSelect>
  );
}

function Area({
  detail,
  calm,
  panel,
}: {
  detail: EstimateDetail;
  calm: boolean;
  panel: RefObject<HTMLElement | null>;
}) {
  const { error } = usePlanLayer();
  const { state } = useStore();
  const { estimate, radius, missing } = detail;
  const selected = state.route.sel;
  const confirmed = estimate.state === "confirmed";
  const addable = selected !== null && isAreaId(selected) && !estimate.area.some((a) => a.id === selected);
  const groups = planGroups(detail);
  const full = estimate.area.length >= MAX_AREA_NODES;

  const remove = (id: string) => {
    // The focused button goes away with its row: focus moves to the next row, else to Confirm area.
    const buttons = removeButtons(panel.current);
    const at = buttons.findIndex((b) => b.dataset.remove === id);
    const next = (buttons[at + 1] ?? buttons[at - 1])?.dataset.remove;
    void estimateStore
      .edit((area) => area.filter((a) => a.id !== id), "proposed")
      .then(() => {
        const to = removeButtons(panel.current).find((b) => b.dataset.remove === next);
        (to ?? panel.current?.querySelector<HTMLButtonElement>(".pl-confirm"))?.focus();
      });
  };

  return (
    <>
      <div className="pl-scroll">
        <div className="pl-origin">
          <span>
            <code>{planSource(estimate.plan_id).name}</code> · {planSource(estimate.plan_id).from}
          </span>
          <small>
            Proposed at commit <code>{estimate.base_sha.slice(0, 7)}</code>
          </small>
        </div>

        <section className="filter-group pl-section" aria-label="Planned area">
          <h3>
            Area <span className="count">{estimate.area.length}</span>
            <span className="pl-of">of {MAX_AREA_NODES}</span>
          </h3>
          <div className="pl-groups">
            <AnimatePresence initial={false}>
              {groups.map((g, i) => (
                // A full area starts with only its first group open, so the panel stays short.
                <Group key={g.path} label={g.path} count={g.rows.length} open={!full || i === 0} calm={calm}>
                  <AnimatePresence initial={false}>
                    {g.rows.map((row) => (
                      <Row key={row.id} row={row} calm={calm} onRemove={remove} />
                    ))}
                  </AnimatePresence>
                </Group>
              ))}
              {missing.length > 0 && (
                <Group
                  key="missing"
                  label="No longer in the index"
                  count={missing.length}
                  open={!full}
                  calm={calm}
                >
                  <AnimatePresence initial={false}>
                    {estimate.area
                      .filter((a) => missing.includes(a.id))
                      .map((a) => (
                        <Row
                          key={a.id}
                          row={{ ...a, name: missingName(a.id) }}
                          calm={calm}
                          missing
                          onRemove={remove}
                        />
                      ))}
                  </AnimatePresence>
                </Group>
              )}
            </AnimatePresence>
          </div>
        </section>

        <p className="pl-radius" data-testid="plan-radius">
          <span>
            <span className="rv-swatch rv-mark-affected" aria-hidden="true" />
            {radius.direct} direct,
          </span>{" "}
          <span>
            <span className="rv-swatch rv-mark-potential" aria-hidden="true" />
            {radius.potential} potential,
          </span>{" "}
          <span>
            <span className="rv-swatch team-swatch-reach" aria-hidden="true" />
            {radius.reachable} reachable
          </span>
        </p>
        {missing.length > 0 && (
          <p className="pl-note">The radius counts leave out nodes that are no longer in the index.</p>
        )}
      </div>

      {error !== null && <Problem text={error} calm={calm} />}

      {selected !== null && (
        // Below 1400px the inspector gives way to this panel, so the selection is named here.
        <p className="pl-selected" title={selected} data-testid="plan-selected">
          Selected: <code>{missingName(selected)}</code>
        </p>
      )}

      <div className="pl-actions">
        <Button
          variant="outline"
          size="sm"
          disabled={!addable}
          title={addable ? undefined : "Select a file or function on the map that is not in the area"}
          onClick={() => {
            if (selected !== null)
              void estimateStore.edit((area) => [...area, { id: selected, confidence: 1 }], "proposed");
          }}
        >
          <Icon icon={PlusSignIcon} size={14} />
          Add selected node
        </Button>
        <Button
          size="sm"
          className="pl-confirm"
          onClick={() => void estimateStore.edit((a) => a, "confirmed")}
        >
          Confirm area
        </Button>
      </div>
      <span className="sr-only" role="status" aria-live="polite">
        {confirmed ? "Area confirmed" : "Area proposed"}
      </span>
    </>
  );
}

function Problem({ text, calm }: { text: string; calm: boolean }) {
  return (
    <motion.p
      role="alert"
      className="pl-error"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: calm ? 0 : 0.15, ease: EASE_OUT }}
    >
      <Icon icon={Alert02Icon} size={14} />
      {text}
    </motion.p>
  );
}

export function PlanPanel() {
  const { list, detail, error } = usePlanLayer();
  const { state, navigate } = useStore();
  const { generation } = useRefresh();
  const calm = useReducedMotion() ?? false;
  const panel = useRef<HTMLElement>(null);
  const close = useClosePlan();
  const chosen = state.route.filters.plan;
  // Focus moves into the panel when the layer turns on.
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, []);
  // Narrowing the window hides the inspector (plan.css): focus inside it moves here instead of dropping to the page.
  useEffect(() => {
    const narrow = window.matchMedia?.("(max-width: 1399px)");
    // The browser may drop the hidden element's focus to the page before the change event, so the last place counts.
    const inside = (el: EventTarget | null) => el instanceof Element && el.closest(".inspector") !== null;
    let last = inside(document.activeElement);
    const onFocus = (e: FocusEvent) => {
      last = inside(e.target);
    };
    const onPress = (e: PointerEvent) => {
      last = inside(e.target) && last;
    };
    const onChange = () => {
      const at = document.activeElement;
      if (narrow?.matches && (inside(at) || (last && (at === null || at === document.body))))
        panel.current?.focus({ preventScroll: true });
    };
    document.addEventListener("focusin", onFocus);
    document.addEventListener("pointerdown", onPress);
    narrow?.addEventListener?.("change", onChange);
    return () => {
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("pointerdown", onPress);
      narrow?.removeEventListener?.("change", onChange);
    };
  }, []);
  // With one estimate there is nothing to choose.
  const only = list?.length === 1 ? list[0]?.plan_id : undefined;
  // Not while the panel is on its way out: closing drops the plan, and writing it back would open the layer again.
  useEffect(() => {
    if (estimateStore.get().on && chosen === undefined && only !== undefined)
      navigate({ filters: { ...state.route.filters, plan: only } });
  }, [chosen, only, navigate, state.route.filters]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `generation` only triggers a new read
  useEffect(() => {
    if (chosen !== undefined) void estimateStore.open(chosen);
  }, [chosen, generation]);
  // A new proposal for the same plan is saved by another process: read again when the tab comes back, as for meta.
  useEffect(() => {
    const reread = () => {
      if (document.visibilityState !== "visible" || !estimateStore.get().on) return;
      void estimateStore.relist();
      if (chosen !== undefined) void estimateStore.open(chosen);
    };
    window.addEventListener("focus", reread);
    document.addEventListener("visibilitychange", reread);
    return () => {
      window.removeEventListener("focus", reread);
      document.removeEventListener("visibilitychange", reread);
    };
  }, [chosen]);
  const shown = detail !== null && detail.estimate.plan_id === chosen ? detail : null;
  const confirmed = shown?.estimate.state === "confirmed";

  return (
    <motion.aside
      ref={panel}
      tabIndex={-1}
      className="glass glass--panel team-panel plan-panel"
      aria-label="Plan"
      data-testid="plan-panel"
      initial={calm ? { opacity: 0 } : { opacity: 0, x: 16 }}
      animate={{ opacity: 1, x: 0 }}
      exit={calm ? { opacity: 0 } : { opacity: 0, x: 16 }}
      transition={{ duration: calm ? 0 : 0.2, ease: EASE_OUT }}
    >
      <header className="team-panel-head">
        <h2 className="panel-title team-panel-title">
          <Icon icon={Target01Icon} size={14} />
          Plan
        </h2>
        {shown && (
          <AnimatePresence mode="wait" initial={false}>
            <motion.span
              key={shown.estimate.state}
              data-testid="plan-state"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: calm ? 0 : 0.12, ease: EASE_OUT }}
            >
              {confirmed ? (
                <Badge variant="default">
                  <Icon icon={Tick02Icon} size={12} />
                  Confirmed
                </Badge>
              ) : (
                <Badge variant="outline">Proposed</Badge>
              )}
            </motion.span>
          </AnimatePresence>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          className="team-panel-close"
          aria-label="Hide the Plan layer"
          onClick={() => {
            close();
            document.getElementById(PLAN_TOGGLE_ID)?.focus();
          }}
        >
          <Icon icon={Cancel01Icon} size={16} />
        </Button>
      </header>

      {list !== null && list.length === 0 && (
        <motion.div
          className="pl-empty"
          data-testid="plan-empty"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: calm ? 0 : 0.15, ease: EASE_OUT }}
        >
          <strong>No estimates yet.</strong>
          <span>
            Run <code>/codeplumb:plan</code> with a description of the change.
          </span>
        </motion.div>
      )}
      {list !== null && list.length > 1 && <Picker list={list} chosen={chosen} />}
      {shown ? (
        <Area detail={shown} calm={calm} panel={panel} />
      ) : (
        error && <Problem text={error} calm={calm} />
      )}
    </motion.aside>
  );
}
