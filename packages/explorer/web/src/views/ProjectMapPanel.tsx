import { Home01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { GraphNode, ViewLevel } from "../api.ts";
import { mapView, useMapView } from "../canvas/mapView.ts";
import { wantsSubsystems } from "../canvas/subsystemInput.ts";
import { affectedWorkspaces, planSubsystems } from "../canvas/subsystems.ts";
import { LargestFiles } from "../components/LargestFiles.tsx";
import { Segment } from "../components/Segment.tsx";
import Breadcrumb from "../components/smoothui/breadcrumb/index.tsx";
import { Button } from "../components/ui/button.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
import { useViewData } from "../hooks.ts";
import { rankView } from "../rankedFiles/store.ts";
import { useRanked } from "../rankedFiles/useRanked.ts";
import type { FilterPanelProps } from "../slots.ts";
import { useStore } from "../store.tsx";
import { currentScheme } from "../theme.ts";
import { workspaceColorAt } from "../workspacePalette.ts";
import { getBool, getList, setBool, setList } from "./filterUtils.ts";
import { HealthColorBy } from "./HealthColorBy.tsx";

const LEVELS: { id: ViewLevel; label: string; hint: string }[] = [
  { id: "repos", label: "Repos", hint: "One box per repo of the workspace" },
  { id: "workspaces", label: "Workspaces", hint: "One box per package or app in the repo" },
  { id: "dirs", label: "Folders", hint: "Workspaces and the folders inside them" },
  { id: "files", label: "Files", hint: "Folders and the files inside them" },
  { id: "symbols", label: "Functions", hint: "Files and the functions inside them" },
];

const HOPS: { hops: number; label: string; hint: string }[] = [
  { hops: 1, label: "Direct", hint: "Workspaces that import the selection's workspace" },
  { hops: 2, label: "2 hops", hint: "Also the workspaces that import those" },
  {
    hops: 0,
    label: "All",
    hint: "Every workspace that depends on it through any chain (import cycles can make this most of the repo)",
  },
];

const KIND_OPTIONS: { id: string; label: string }[] = [
  { id: "function", label: "Functions" },
  { id: "method", label: "Methods" },
  { id: "component", label: "Components" },
  { id: "hook", label: "Hooks" },
  { id: "class", label: "Classes" },
  { id: "type", label: "Types" },
  { id: "interface", label: "Interfaces" },
  { id: "enum", label: "Enums" },
  { id: "const", label: "Constants" },
];
/** What the server shows when no `kinds` filter is given. */
const DEFAULT_KINDS = ["function", "method", "component", "hook"];

/** The focus node and its ancestors, outermost first, read from the `parent` links in the response. */
export function breadcrumbTrail(nodes: GraphNode[], focus: string | null): GraphNode[] {
  if (!focus) return [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const trail: GraphNode[] = [];
  for (let n = byId.get(focus); n; n = n.parent ? byId.get(n.parent) : undefined) {
    trail.unshift(n);
    if (trail.length > 50) break;
  }
  return trail;
}

function Check({
  label,
  checked,
  onChange,
  title,
  dot,
  note,
  onHover,
  onPick,
  active,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  title?: string;
  dot?: string;
  note?: string;
  onHover?: (on: boolean) => void;
  /** Makes the name a button: clicking it calls this, and the checkbox is left alone. */
  onPick?: () => void;
  active?: boolean;
}) {
  return (
    <label
      className={active ? "check is-active" : "check"}
      title={title}
      onMouseEnter={onHover ? () => onHover(true) : undefined}
      onMouseLeave={onHover ? () => onHover(false) : undefined}
    >
      <Checkbox
        checked={checked}
        onCheckedChange={(checked) => onChange(checked)}
        onFocus={onHover ? () => onHover(true) : undefined}
        onBlur={onHover ? () => onHover(false) : undefined}
      />
      {dot && <span className="kind-dot" style={{ background: dot }} aria-hidden="true" />}
      {onPick ? (
        <button type="button" className="check-text check-pick" onClick={onPick} title={title}>
          <span className="check-label">{label}</span>
          {note && <span className="check-note">{note}</span>}
        </button>
      ) : (
        <span className="check-text">
          <span className="check-label">{label}</span>
          {note && <span className="check-note">{note}</span>}
        </span>
      )}
    </label>
  );
}

/** "1,700 functions · 260 files", from the workspace node's own counts. */
export function workspaceCounts(w: GraphNode): string | undefined {
  const fn = w.stats?.functions;
  const files = w.stats?.files;
  const parts: string[] = [];
  if (fn !== undefined) parts.push(`${fn.toLocaleString("en-US")} ${fn === 1 ? "function" : "functions"}`);
  if (files !== undefined) parts.push(`${files.toLocaleString("en-US")} ${files === 1 ? "file" : "files"}`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function ProjectMapPanel({
  nodes,
  edges,
  filters,
  onFiltersChange,
  route,
  onRouteChange,
}: FilterPanelProps) {
  // The workspace list always comes from an unfiltered request, so unticked workspaces stay in the list.
  // The mock-only `scenario` flag is the one filter that travels along, so the mock serves the same dataset.
  const all = useViewData("project-map", {
    focus: null,
    level: "workspaces",
    hops: null,
    filters: filters.scenario ? { scenario: filters.scenario } : {},
  });
  const ui = useMapView();
  // A workspace of several repos adds the Repos level and a list of the repos to filter by.
  const repos = useStore().state.meta?.repos ?? [];
  const multiRepo = repos.length > 1;
  const pickedRepos = getList(filters, "repos");
  const setRepo = (name: string, on: boolean) => {
    const current = pickedRepos ?? repos;
    const next = on ? [...new Set([...current, name])] : current.filter((x) => x !== name);
    onFiltersChange(setList(filters, "repos", next.length === 0 ? repos : next, repos));
  };
  const workspaces = [...(all.data?.nodes ?? nodes)]
    .filter((n) => n.kind === "workspace")
    .sort((a, b) => (b.stats?.functions ?? 0) - (a.stats?.functions ?? 0) || (a.id < b.id ? -1 : 1));
  // The same color as the canvas: the subsystem's color on a big map, else the workspace's position among all
  // workspaces sorted by id.
  const scheme = currentScheme();
  const allNodes = all.data?.nodes ?? nodes;
  const bigMap = wantsSubsystems(allNodes);
  const colourRank: ReadonlyMap<string, number> =
    bigMap && ui.subsystems
      ? planSubsystems(allNodes).colorRank
      : new Map([...workspaces].sort((a, b) => (a.id < b.id ? -1 : 1)).map((w, i) => [w.id, i] as const));
  // Blast radius of the selected node, at workspace granularity (the canvas uses the same rule).
  const sel = route?.sel ?? (ui.affectedOnly ? ui.affectedTarget : null);
  const selNode = sel ? nodes.find((n) => n.id === sel) : undefined;
  const affected = sel ? affectedWorkspaces(nodes, edges, sel, ui.showDeclared, ui.affectedHops) : null;
  const picked = getList(filters, "workspaces");
  const isOn = (id: string) => (picked ? picked.includes(id) : true);
  const setWorkspace = (id: string, on: boolean) => {
    const ids = workspaces.map((w) => w.id).sort();
    const current = picked ?? ids;
    const next = on ? [...new Set([...current, id])] : current.filter((x) => x !== id);
    onFiltersChange(setList(filters, "workspaces", next.length === 0 ? ids : next, ids));
  };

  const kinds = getList(filters, "kinds") ?? DEFAULT_KINDS;
  const setKind = (id: string, on: boolean) => {
    const next = on ? [...new Set([...kinds, id])] : kinds.filter((k) => k !== id);
    onFiltersChange(setList(filters, "kinds", next.length === 0 ? DEFAULT_KINDS : next, DEFAULT_KINDS));
  };

  const focus = route?.focus ?? null;
  const trail = breadcrumbTrail(nodes, focus);
  const focusNode = trail[trail.length - 1];
  // With no explicit level the server shows Files, or just the direct contents when a focus is set.
  const level = route?.level ?? (focus ? null : "files");
  const ranked = useRanked(nodes, getBool(filters, "hideTests", true), level === "files");

  return (
    <div className="filter-panel" data-view="project-map">
      {route && onRouteChange && (
        <>
          <HealthColorBy />

          <section className="filter-group" aria-label="Where you are">
            <h3>Where you are</h3>
            {focus ? (
              <>
                <Breadcrumb
                  className="breadcrumb"
                  items={[
                    {
                      label: (
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => onRouteChange({ focus: null, level: null })}
                        >
                          Whole repo
                        </button>
                      ),
                    },
                    ...trail.map((n, i) =>
                      i === trail.length - 1
                        ? {
                            label: <span title={n.path ?? n.id}>{n.label}</span>,
                            current: "location" as const,
                          }
                        : {
                            label: (
                              <button
                                type="button"
                                className="link-btn"
                                title={n.path ?? n.id}
                                onClick={() => onRouteChange({ focus: n.id, level: null })}
                              >
                                {n.label}
                              </button>
                            ),
                          },
                    ),
                    ...(trail.length === 0 ? [{ label: <span className="muted">{focus}</span> }] : []),
                  ]}
                />
                <Button variant="outline" onClick={() => onRouteChange({ focus: null, level: null })}>
                  <HugeiconsIcon icon={Home01Icon} size={14} aria-hidden="true" />
                  Show whole repo
                </Button>
              </>
            ) : (
              <p className="muted">
                {ui.zoomedInto
                  ? `Zoomed into ${ui.zoomedInto}.`
                  : `Showing the whole repo. ${
                      level === "files"
                        ? "Double-click a tile to look inside."
                        : "Double-click a workspace, folder or file to look inside it."
                    }`}
              </p>
            )}
          </section>

          <section className="filter-group" aria-label="Detail level">
            <h3>How much detail</h3>
            <div className="segmented" role="radiogroup" aria-label="Detail level">
              {LEVELS.filter((l) => l.id !== "repos" || multiRepo).map((l) => (
                <Segment
                  key={l.id}
                  checked={level === l.id}
                  title={l.hint}
                  onClick={() => onRouteChange({ level: l.id })}
                >
                  {l.label}
                </Segment>
              ))}
            </div>
            {focus && !route.level && focusNode && (
              <p className="muted">Showing what is directly inside {focusNode.label}.</p>
            )}
          </section>

          {level === "files" && (
            <LargestFiles
              files={ranked.files}
              scope={ranked.scope}
              scopes={ranked.scopes}
              onScope={rankView.setScope}
              colorOf={(id) => workspaceColorAt(colourRank.get(id) ?? 0, scheme)}
              onSelect={(id) => onRouteChange({ sel: id })}
              onFocus={rankView.focus}
              onHover={rankView.setHoverFile}
              selectedId={route.sel}
            />
          )}
        </>
      )}

      <section className="filter-group" aria-label="Blast radius">
        <h3>Blast radius</h3>
        <Check
          label="Affected only"
          title="Show only the selected code's workspace and the workspaces that depend on it"
          checked={ui.affectedOnly}
          onChange={(on) => mapView.setAffectedOnly(on)}
        />
        <div className="segmented" role="radiogroup" aria-label="Blast radius reach">
          {HOPS.map((h) => (
            <Segment
              key={h.hops}
              checked={ui.affectedHops === h.hops}
              title={h.hint}
              onClick={() => mapView.setAffectedHops(h.hops)}
            >
              {h.label}
            </Segment>
          ))}
        </div>
        <p className="muted" data-testid="blast-radius-note">
          {!sel
            ? "Select a workspace, folder, file or function to see what a change to it affects."
            : affected
              ? `${selNode?.shortLabel ?? selNode?.label ?? "The selection"}: ${affected.size} of ${workspaces.length} workspaces affected${ui.affectedOnly ? "; the rest are hidden" : ""}.`
              : "The selection is not on the map."}
        </p>
      </section>

      {multiRepo && (
        <section className="filter-group" aria-label="Repos">
          <h3>Repos</h3>
          {repos.map((name) => (
            <Check
              key={name}
              label={name}
              checked={pickedRepos ? pickedRepos.includes(name) : true}
              onChange={(on) => setRepo(name, on)}
            />
          ))}
          {pickedRepos && (
            <button
              type="button"
              className="link-btn"
              onClick={() => onFiltersChange(setList(filters, "repos", [], []))}
            >
              Show all repos
            </button>
          )}
        </section>
      )}

      <section className="filter-group" aria-label="Workspaces">
        <h3>Workspaces</h3>
        {workspaces.length === 0 && (
          <p className="muted">{all.loading ? "Loading workspaces…" : "No workspaces found."}</p>
        )}
        {workspaces.map((w) => (
          <Check
            key={w.id}
            label={w.shortLabel ?? w.label}
            checked={isOn(w.id)}
            dot={workspaceColorAt(colourRank.get(w.id) ?? 0, scheme)}
            note={workspaceCounts(w)}
            title={w.path ? `${w.label} (${w.path})` : w.label}
            onChange={(on) => setWorkspace(w.id, on)}
            onHover={(on) => mapView.setHoverWorkspace(on ? w.id : null)}
            onPick={
              onRouteChange ? () => onRouteChange({ sel: route?.sel === w.id ? null : w.id }) : undefined
            }
            active={route?.sel === w.id}
          />
        ))}
        {picked && (
          <button
            type="button"
            className="link-btn"
            onClick={() => onFiltersChange(setList(filters, "workspaces", [], []))}
          >
            Show all workspaces
          </button>
        )}
      </section>

      {level === "symbols" && (
        <section className="filter-group" aria-label="Kinds of code">
          <h3>Kinds of code</h3>
          <p className="muted">Color of each function cell. Untick a kind to hide it.</p>
          {KIND_OPTIONS.map((k) => (
            <Check
              key={k.id}
              label={k.label}
              checked={kinds.includes(k.id)}
              dot={`var(--kind-${k.id}, var(--muted))`}
              onChange={(on) => setKind(k.id, on)}
            />
          ))}
        </section>
      )}

      <section className="filter-group" aria-label="Show or hide">
        <h3>Show or hide</h3>
        <Check
          label="Exported only"
          title="Only code that other files can import"
          checked={getBool(filters, "exportedOnly", false)}
          onChange={(on) => onFiltersChange(setBool(filters, "exportedOnly", on, false))}
        />
        <Check
          label="Hide tests"
          title="Leave out test and spec files"
          checked={getBool(filters, "hideTests", true)}
          onChange={(on) => onFiltersChange(setBool(filters, "hideTests", on, true))}
        />
        {bigMap && (
          <Check
            label="Group into subsystems"
            title="One container per folder of workspaces; families of similar workspaces and small ones drawn as one box (click a box to open it)"
            checked={ui.subsystems}
            onChange={(on) => mapView.setSubsystems(on)}
          />
        )}
        {bigMap && (
          <Check
            label="Show every link"
            title="Draw every link between boxes; off, each box shows only its heaviest links"
            checked={ui.allLinks}
            onChange={(on) => mapView.setAllLinks(on)}
          />
        )}
        {bigMap && ui.subsystems && ui.expanded.size > 0 && (
          <button type="button" className="link-btn" onClick={() => mapView.collapseAll()}>
            Close {ui.expanded.size === 1 ? "the open group" : `all ${ui.expanded.size} open groups`}
          </button>
        )}
        <Check
          label="Show declared dependencies"
          title="Also draw links that only come from package.json dependencies, with no imports"
          checked={ui.showDeclared}
          onChange={(on) => mapView.setShowDeclared(on)}
        />
        <Check
          label="Show npm packages"
          title="Add the third-party packages your code imports"
          checked={getBool(filters, "showExternal", false)}
          onChange={(on) => onFiltersChange(setBool(filters, "showExternal", on, false))}
        />
      </section>
    </div>
  );
}
