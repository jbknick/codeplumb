import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  MoreHorizontalIcon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useId, useRef, useState } from "react";
import type { TeamView, TeamViewsData } from "../api.ts";
import { useTeamActions } from "../teamActions.ts";
import { ageWords, currentAge, STALE_AFTER_S } from "../views/teamModel.ts";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";

interface Props {
  team: TeamViewsData;
  /** `Date.now()` when `team` was read, for the age on the Team heading. */
  loadedAt: number | null;
  /** The id of the open saved view. */
  current: string | null;
  onPick: (id: string) => void;
}

/**
 * Inline saved-views list inside SideNav when the repo has a team cache: personal views (`Your views`) with
 * `Local` / `Published` tags, then `Team` views with freshness age, `Default` / `Team` tags, and per-row
 * `…` actions (`Publish to team` / `Remove from team`) plus an always-mounted `aria-live="polite"` result line.
 * Every view name is untrusted teammate text and renders as a plain React text node.
 */
export function TeamViewsMenu({ team, loadedAt, current, onPick }: Props) {
  const [more, setMore] = useState<string | null>(null);
  const actions = useTeamActions();
  const rootRef = useRef<HTMLDivElement>(null);
  const moreButtons = useRef(new Map<string, HTMLButtonElement>());
  const teamHeading = useId();
  const mineHeading = useId();

  // Your own published view stays under Your views, marked Published; its copy in the team's list (`own`) is not repeated.
  const mine = team.views.filter((v) => v.origin === "local");
  const theirs = team.views.filter((v) => v.origin === "team" && v.own !== true);
  const age = currentAge(team.age_s, loadedAt, Date.now());
  const stale = age !== null && age > STALE_AFTER_S;

  // When an action removes a row, keep focus on a stable saved-view control inside the section.
  const answered = actions.result;
  useEffect(() => {
    const root = rootRef.current;
    if (!answered || !root || root.contains(document.activeElement)) return;
    root.querySelector<HTMLElement>("button")?.focus();
  }, [answered]);

  const row = (v: TeamView, fromTeam: boolean) => {
    const key = `${fromTeam ? "team" : "local"}:${v.id}`;
    const isPublished = !fromTeam && v.published === true;
    const checked = v.id === current && (fromTeam || isPublished || v.shadowed !== true);
    const expanded = more === key;
    const removing = fromTeam || isPublished;
    const isDefault = fromTeam && v.id === team.default_view;
    return (
      <div key={key} className="views-block">
        <div className="views-row">
          <button
            type="button"
            aria-current={checked ? "true" : undefined}
            data-saved-view-id={v.id}
            data-saved-views-focus={checked ? "true" : undefined}
            className="views-item"
            data-testid={fromTeam ? "team-view-item" : "own-view-item"}
            title={v.name}
            onClick={() => onPick(v.id)}
          >
            <span className="views-name">{v.name}</span>
            {isDefault ? (
              <>
                <Badge
                  variant="secondary"
                  className="saved-tag saved-tag--plum views-pop"
                  data-testid="default-badge"
                  aria-hidden="true"
                >
                  Default
                </Badge>
                <span className="sr-only">Team default</span>
              </>
            ) : isPublished ? (
              <Badge
                variant="secondary"
                className="saved-tag saved-tag--plum views-pop"
                data-testid="published-marker"
              >
                Published
              </Badge>
            ) : (
              <Badge variant="secondary" className="saved-tag" aria-hidden="true">
                {fromTeam ? "Team" : "Local"}
              </Badge>
            )}
          </button>
          <Button
            ref={(el) => {
              if (el) moreButtons.current.set(key, el);
              else moreButtons.current.delete(key);
            }}
            type="button"
            variant="ghost"
            size="icon-xs"
            className="views-more"
            aria-label={`More actions for ${v.name}`}
            aria-expanded={expanded}
            onClick={() => setMore(expanded ? null : key)}
          >
            <HugeiconsIcon icon={MoreHorizontalIcon} size={14} aria-hidden="true" />
          </Button>
        </div>
        {expanded && (
          <button
            type="button"
            className="views-item views-action"
            aria-disabled={actions.busy}
            onClick={() => {
              moreButtons.current.get(key)?.focus();
              void actions.run("view", v.id, !removing);
              setMore(null);
            }}
          >
            <HugeiconsIcon icon={removing ? Delete02Icon : Upload01Icon} size={14} aria-hidden="true" />
            <span className="views-name">{removing ? "Remove from team" : "Publish to team"}</span>
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="saved-views-wrap" ref={rootRef} data-testid="team-views-list">
      <div className="saved-inline-list">
        {mine.length > 0 && (
          <fieldset aria-labelledby={mineHeading} className="views-group">
            <div id={mineHeading} className="views-heading">
              Your views
            </div>
            {mine.map((v) => row(v, false))}
          </fieldset>
        )}
        <fieldset aria-labelledby={teamHeading} className="views-group" data-testid="team-group">
          <div className="views-heading">
            <span id={teamHeading}>Team</span>
            {age !== null && (
              <span className={`views-pulled${stale ? " views-stale" : ""}`} data-testid="views-pulled">
                pulled {ageWords(age)} ago
              </span>
            )}
          </div>
          {theirs.length === 0 && <p className="views-empty">No team views yet.</p>}
          {theirs.map((v) => row(v, true))}
        </fieldset>
      </div>
      {/* Always mounted (empty while idle, never display: none) so screen readers announce action results. */}
      <div className="views-result" aria-live="polite" data-testid="views-result">
        {actions.result && (
          <p className="views-result-line" data-tone={actions.result.tone} data-testid="views-result-line">
            <HugeiconsIcon
              icon={actions.result.tone === "ok" ? CheckmarkCircle02Icon : Alert02Icon}
              size={14}
              aria-hidden="true"
            />
            <span>{actions.result.text}</span>
          </p>
        )}
      </div>
    </div>
  );
}
