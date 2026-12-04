// The Team layer's side panel. Top to bottom: the heading, how old the data is, the people filter, then one row per
// open change set; the picked row opens to show its blast radius, the map legend and the code it changes.
// Titles and owner names come from outside the machine and are rendered as React text only.
import {
  Cancel01Icon,
  ComputerTerminal01Icon,
  GitBranchIcon,
  GitPullRequestIcon,
  RefreshIcon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import type { IconSvgElement } from "@hugeicons/react";
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import type { TeamChangeSet, TeamLayerData } from "../api.ts";
import { TabsIndicator, TabsList, TabsRoot, TabsTab } from "../components/smoothui/tabs/index.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
import { type SessionAge, sessionAge, sessionAgeText } from "../sessionAge.ts";
import { useStore } from "../store.tsx";
import { initialStyle } from "./personColours.ts";
import { ReviewLegend } from "./ReviewLegend.tsx";
import { Icon, initialOf, Swatch } from "./TeamBits.tsx";
import { CollisionSection, RowBadges } from "./TeamCollisions.tsx";
import { TeamLayerRings } from "./TeamLayerRings.tsx";
import { TEAM_TOGGLE_ID } from "./TeamLayerToggle.tsx";
import {
  ageWords,
  changedRows,
  countFor,
  countText,
  currentAge,
  KIND_WORDS,
  SHOW_OPTIONS,
  type ShowKind,
  STALE_AFTER_S,
  STATE_WORDS,
  tierCounts,
  titleOf,
  visibleSets,
} from "./teamModel.ts";
import { teamStore, useTeam } from "./teamStore.ts";
import "./review.css";
import "./team.css";

const EASE_OUT = [0.23, 1, 0.32, 1] as const;
/** The row detail opens from, and closes to, no height. */
const SHUT = { opacity: 0, height: 0 };
const AJAR = { opacity: 1, height: "auto" };
const SLID_OUT = { opacity: 0, x: 16 };
const SLID_IN = { opacity: 1, x: 0 };
const FIRST_PAINT = false;
const USER_MOTION = "user" as const;
/** How often the age of the data is worked out again. */
const AGE_TICK_MS = 60_000;

/** A person's initial on their own color, the color their map markers use. */
function PersonChip({ name, people }: { name: string; people: readonly string[] }) {
  return (
    <span className="team-chip" style={initialStyle(people, name)} aria-hidden="true">
      {initialOf(name)}
    </span>
  );
}

/** The clock, read again every `everyMs` and whenever the data is read again. */
function useClock(everyMs: number, readAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new read of the data restarts the clock
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs, readAt]);
  return now;
}

/** How old the data is: the age it had when it was read plus the time since, so it ages without a Refresh. */
function Pulled({ ageWhenRead }: { ageWhenRead: number | null }) {
  const { state } = useStore();
  const team = useTeam();
  const age = currentAge(ageWhenRead, team.loadedAt, useClock(AGE_TICK_MS, team.loadedAt));
  const stale = age !== null && age > STALE_AFTER_S;
  return (
    <div className={stale ? "team-pulled is-stale" : "team-pulled"} data-testid="team-freshness">
      <p className="team-pulled-line">
        {age === null ? (
          "Team data has no pull time"
        ) : (
          <>
            Team data pulled <strong>{ageWords(age)}</strong> ago
          </>
        )}
      </p>
      <Button
        variant="outline"
        size="xs"
        title="Read the local team cache again"
        disabled={team.refreshing}
        onClick={() => void teamStore.refresh(state.route.filters.scenario)}
      >
        <Icon icon={RefreshIcon} size={12} />
        Refresh
      </Button>
      <p className="team-pulled-note">
        Refresh re-reads the local cache. <code>codeplumb team status --pull</code> fetches new data.
      </p>
    </div>
  );
}

/** The four counts under a change set's title. */
function TierLine({ set }: { set: TeamChangeSet }) {
  const c = tierCounts(set);
  const parts = [
    { tone: "modified", tip: "Changed nodes", text: `${countText(c.changed, c.changedFloor)} changed` },
    { tone: "affected", tip: "Directly affected", text: `${countText(c.direct, c.floor.direct)} direct` },
    {
      tone: "potential",
      tip: "Potentially affected",
      text: `${countText(c.potential, c.floor.potential)} potential`,
    },
    { tone: "reach", tip: "Reachable", text: `${countText(c.reachable, c.floor.reachable)} reachable` },
  ] as const;
  return (
    <span className="team-tiers">
      {parts.map((p) => (
        <span key={p.tone} title={p.tip}>
          <Swatch tone={p.tone} />
          {p.text}
        </span>
      ))}
    </span>
  );
}

/** What the picked change set shows below its row: its collisions, radius bands, the map legend and the changed code. */
function Detail({
  set,
  data,
  onPickOther,
}: {
  set: TeamChangeSet;
  data: TeamLayerData;
  onPickOther: (id: string) => void;
}) {
  const { selectNode } = useStore();
  const rows = changedRows(set);
  const c = tierCounts(set);
  return (
    <>
      <CollisionSection data={data} set={set} onPick={onPickOther} />
      <TeamLayerRings set={set} />
      <ReviewLegend
        mode="2d"
        reachable
        session={set.kind === "session"}
        lines="solid"
        kinds={["modified"]}
        className="team-legend"
      />
      <h4 className="team-detail-title">
        Changed nodes <span className="count">{countText(c.changed, c.changedFloor)}</span>
      </h4>
      <ul className="team-changed" data-testid="team-nodes">
        {rows.map((n) => (
          <li key={n.id}>
            <button
              type="button"
              className="team-changed-btn"
              aria-label={`${n.name}, in ${n.path}. Opens the inspector`}
              onClick={() => selectNode(n.id)}
            >
              <Swatch tone="modified" />
              <span className="team-changed-text">
                <span className="team-changed-name">{n.name}</span>
                <span className="team-changed-path">
                  {n.path} · {n.isFile ? "file" : "modified"}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {c.changedFloor && (
        <p className="team-pulled-note">
          Showing the first {c.changed} changed nodes; more are in the team data.
        </p>
      )}
    </>
  );
}

function People({ data, picked }: { data: TeamLayerData; picked: readonly string[] }) {
  const toggle = (name: string, on: boolean) =>
    teamStore.setPeople(on ? [...picked, name] : picked.filter((p) => p !== name));
  return (
    <fieldset className="team-people">
      <legend>People</legend>
      {data.people.map((name) => (
        <label key={name} className="team-person">
          <Checkbox
            checked={picked.includes(name)}
            onCheckedChange={(on) => toggle(name, on)}
            aria-label={name}
          />
          <PersonChip name={name} people={data.people} />
          <span className="team-person-name">{name}</span>
          <span className="team-person-count">{countFor(data, name)}</span>
        </label>
      ))}
      {picked.length > 0 && (
        <button type="button" className="link-btn" onClick={() => teamStore.setPeople([])}>
          Show everyone
        </button>
      )}
    </fieldset>
  );
}

/** The icon of each kind of change set, beside its row. */
const KIND_ICONS: Record<TeamChangeSet["kind"], IconSvgElement> = {
  pr: GitPullRequestIcon,
  branch: GitBranchIcon,
  session: ComputerTerminal01Icon,
};
const SHOW_LABEL_ID = "team-show-label";

/**
 * The `Show` filter: a segmented control (SmoothUI tabs) with no panels, one list below it. The arrow keys move between
 * the options and pick one, as in a radio group; the control and the people filter combine.
 */
function ShowFilter({ show }: { show: ShowKind }) {
  return (
    <div className="team-show">
      <span id={SHOW_LABEL_ID} className="team-filter-label">
        Show
      </span>
      <TabsRoot value={show} onValueChange={(next) => teamStore.setShow(next as ShowKind)}>
        <TabsList variant="segment" activateOnFocus aria-labelledby={SHOW_LABEL_ID} data-testid="team-show">
          {SHOW_OPTIONS.map((o) => (
            <TabsTab
              key={o.value}
              value={o.value}
              className="team-show-tab flex-auto px-1.5 py-1 text-[12.5px] whitespace-nowrap"
            >
              {o.label}
            </TabsTab>
          ))}
          <TabsIndicator />
        </TabsList>
      </TabsRoot>
    </div>
  );
}

/** What the list says when the filters leave it no row. */
function Empty({ data, show }: { data: TeamLayerData; show: ShowKind }) {
  if (show === "session" && !data.change_sets.some((c) => c.kind === "session"))
    return (
      <div className="team-empty" data-testid="team-empty-sessions">
        <span className="team-empty-icon">
          <Icon icon={ComputerTerminal01Icon} size={16} />
        </span>
        <p>
          No active sessions. A developer turns them on with <code>team.upload.working</code> on their
          machine.
        </p>
      </div>
    );
  if (data.change_sets.length === 0) return <p className="muted">No open pull requests in the team data</p>;
  return <p className="muted">No open changes match the filters</p>;
}

/** What the filters are set to, in words: the list's description, so a screen reader hears both filters. */
function filterWords(show: ShowKind, people: readonly string[]): string {
  const kind = SHOW_OPTIONS.find((o) => o.value === show)?.label ?? "All";
  return `Filters: show ${kind}; people ${people.length === 0 ? "everyone" : people.join(", ")}.`;
}

/** The row's age line for a session: `5 min ago`, and ` · idle` after 30 quiet minutes. Null before the first pull. */
function ageOf(set: TeamChangeSet, generatedAt: string | null): SessionAge | null {
  return set.kind === "session" && generatedAt !== null ? sessionAge(set.updated_at, generatedAt) : null;
}

export function TeamLayerPanel() {
  const team = useTeam();
  const calm = useReducedMotion() ?? false;
  const panel = useRef<HTMLElement>(null);
  // Focus moves into the panel when the layer turns on.
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, []);
  const data = team.data;
  if (!data) return null;
  const sets = visibleSets(data, team.people, team.show);
  const picked = sets.find((c) => c.id === team.pickedId) ?? null;
  const spring = { duration: calm ? 0 : 0.2, ease: EASE_OUT };
  // A collision row picks the change set on the other side: when the filter hid its owner, the owner is added to the
  // filter so the row is there, and focus follows to the row, because the row that held focus closes with its section.
  const pickOther = (id: string) => {
    const other = data.change_sets.find((c) => c.id === id);
    if (other !== undefined && team.people.length > 0 && !team.people.includes(other.owner))
      teamStore.setPeople([...team.people, other.owner]);
    // The same for the `Show` filter: when it hides the other change's kind, it goes back to `All`.
    if (other !== undefined && team.show !== "all" && other.kind !== team.show) teamStore.setShow("all");
    teamStore.pick(id);
    requestAnimationFrame(() => {
      for (const el of document.querySelectorAll<HTMLElement>("[data-entry-id]"))
        if (el.dataset.entryId === id) el.querySelector<HTMLElement>(".team-entry-btn")?.focus();
    });
  };

  return (
    <MotionConfig reducedMotion={USER_MOTION}>
      <motion.aside
        ref={panel}
        tabIndex={-1}
        className="glass glass--panel team-panel"
        aria-label="Team layer panel"
        data-testid="team-panel"
        initial={calm ? { opacity: 0 } : SLID_OUT}
        animate={SLID_IN}
        exit={calm ? { opacity: 0 } : SLID_OUT}
        transition={{ duration: calm ? 0 : 0.2, ease: EASE_OUT }}
      >
        <header className="team-panel-head">
          <h2 className="panel-title team-panel-title">
            <Icon icon={UserGroupIcon} size={14} />
            Team
          </h2>
          <Badge variant="secondary">{`${sets.length} open`}</Badge>
          <Button
            variant="ghost"
            size="icon-sm"
            className="team-panel-close"
            aria-label="Close the Team layer"
            onClick={() => {
              teamStore.setOn(false);
              // The panel (and this button) go away: focus goes back to the switch that opened it.
              document.getElementById(TEAM_TOGGLE_ID)?.focus();
            }}
          >
            <Icon icon={Cancel01Icon} size={16} />
          </Button>
        </header>

        <Pulled ageWhenRead={data.age_s} />

        <fieldset className="team-filters">
          <legend className="sr-only">Filters</legend>
          <ShowFilter show={team.show} />
          {data.people.length > 0 && <People data={data} picked={team.people} />}
        </fieldset>

        <section className="team-open" aria-label="Open changes" aria-describedby="team-filter-words">
          <p id="team-filter-words" className="sr-only">
            {filterWords(team.show, team.people)}
          </p>
          <h3>
            Open changes <span className="count">{String(sets.length)}</span>
          </h3>
          {sets.length === 0 && <Empty data={data} show={team.show} />}
          <ul className="team-entries">
            <AnimatePresence initial={FIRST_PAINT}>
              {sets.map((c) => {
                const isPicked = team.pickedId === c.id;
                const age = ageOf(c, data.generated_at);
                const nodes = tierCounts(c);
                return (
                  <motion.li
                    key={c.id}
                    layout={!calm}
                    initial={SHUT}
                    animate={AJAR}
                    exit={SHUT}
                    transition={spring}
                    data-testid="team-entry"
                    data-owner={c.owner}
                    data-kind={c.kind}
                    data-entry-id={c.id}
                  >
                    {/* The head holds the row's button and, beside it, the badges: a badge can be a button of its
                        own (the own mark's tooltip), and a button may not hold one. */}
                    <div
                      className={age?.idle ? "team-entry-head is-idle" : "team-entry-head"}
                      data-idle={age?.idle ? "true" : undefined}
                    >
                      {isPicked && (
                        <motion.span
                          layoutId="team-entry-mark"
                          className="team-entry-mark"
                          transition={{ duration: calm ? 0 : 0.2, ease: EASE_OUT }}
                        />
                      )}
                      <button
                        type="button"
                        className="team-entry-btn"
                        aria-pressed={isPicked}
                        onClick={() => teamStore.pick(isPicked ? null : c.id)}
                      >
                        <span className="team-entry-top">
                          <span className="team-kind-icon">
                            <Icon icon={KIND_ICONS[c.kind]} size={14} />
                          </span>
                          {c.kind === "session" ? (
                            <code className="team-entry-ref is-title" data-testid="team-entry-ref">
                              {c.head_ref}
                            </code>
                          ) : (
                            <span className="team-entry-title">{titleOf(c)}</span>
                          )}
                          <Badge variant="outline" className="team-kind" data-testid="team-kind">
                            {KIND_WORDS[c.kind]}
                          </Badge>
                        </span>
                        {c.kind !== "session" && (
                          <code className="team-entry-ref" data-testid="team-entry-ref">
                            {c.head_ref}
                          </code>
                        )}
                        <span className="team-entry-by">
                          <PersonChip name={c.owner} people={data.people} />
                          {c.kind === "session" ? (
                            <>
                              {c.owner} · {countText(nodes.changed, nodes.changedFloor)}{" "}
                              {nodes.changed === 1 && !nodes.changedFloor ? "node" : "nodes"}
                              {age !== null && (
                                <>
                                  {" · "}
                                  <span data-testid="team-entry-age">{sessionAgeText(age)}</span>
                                </>
                              )}
                            </>
                          ) : (
                            <>
                              {c.owner}
                              {c.pr !== undefined ? ` · #${c.pr}` : ""} · {STATE_WORDS[c.state]}
                            </>
                          )}
                        </span>
                        {!picked && <TierLine set={c} />}
                      </button>
                      {(!picked || isPicked) && <RowBadges data={data} set={c} />}
                    </div>
                    <AnimatePresence initial={FIRST_PAINT}>
                      {isPicked && (
                        <motion.div
                          className="team-detail"
                          initial={SHUT}
                          animate={AJAR}
                          exit={SHUT}
                          transition={{ duration: calm ? 0 : 0.22, ease: EASE_OUT }}
                        >
                          <Detail set={c} data={data} onPickOther={pickOther} />
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </motion.li>
                );
              })}
            </AnimatePresence>
          </ul>
        </section>
      </motion.aside>
    </MotionConfig>
  );
}
