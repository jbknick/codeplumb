// The Team layer's collision marks in the panel: a tier badge per collision on each change set's row, and the
// `Collisions` section of the picked change set. Everything here is computed from `collisions` of
// `GET /api/team/layer`; nothing is a request, and nothing blocks. The tier is always text on the badge, and the
// refs and owner names come from teammates, so they are rendered as React text only.
import { ArrowDown01Icon, ArrowUp01Icon, UserIcon } from "@hugeicons/core-free-icons";
import { motion, useReducedMotion } from "motion/react";
import type { TeamChangeSet, TeamCollision, TeamLayerData } from "../api.ts";
import { Badge } from "../components/ui/badge.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../components/ui/collapsible.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/ui/tooltip.tsx";
import { Icon } from "./TeamBits.tsx";
import {
  badgeName,
  badgeText,
  collisionLine,
  collisionsOf,
  type LandFirst,
  landFirstOf,
  OWN_TEXT,
  sharedText,
} from "./teamModel.ts";

const EASE_OUT = [0.23, 1, 0.32, 1] as const;
/** The badges come in after the map's pins (180 ms in, 20 ms apart). */
const AFTER_PINS_S = 0.25;
const STAGGER_S = 0.02;
/** How long the pointer rests on an own badge before its tooltip opens; keyboard focus opens it at once. */
const TIP_DELAY_MS = 300;

/**
 * One collision's tier as a badge. The tier is the text of the badge (`direct`, `potential`, `reachable`, then `via hub`
 * when only a collapsed hub links the two), so no color carries it alone. `name` is the accessible name when the badge
 * stands by itself on a row. It fades and scales in from 0.85 over 150 ms; with reduced motion it only fades.
 *
 * A collision between two change sets of one owner (`own`) also carries a small user icon, decorative: the badge on a
 * row is then a native `<button type="button">` named `<tier> collision with <ref>, both changes are yours` and opens
 * the tooltip `Both changes are yours` (after 300 ms of hover, at once on focus, closed by Escape). It must not sit
 * inside another button: `RowBadges` is a sibling of the row's button. A badge inside a button (`name` unset) shows
 * the icon only; the button carries the tooltip.
 */
export function TierBadge({
  collision,
  name,
  index = 0,
  delay = AFTER_PINS_S,
}: {
  collision: TeamCollision;
  name?: string;
  index?: number;
  delay?: number;
}) {
  const calm = useReducedMotion() ?? false;
  const own = collision.own === true;
  const focusable = own && name !== undefined;
  const badge = (props: object = {}) => (
    <Badge
      variant="outline"
      className="team-tier"
      data-tier={collision.tier}
      data-own={own ? "true" : undefined}
      data-testid="collision-badge"
      {...(name === undefined
        ? {}
        : focusable
          ? { "aria-label": name }
          : { role: "img", "aria-label": name })}
      {...props}
    >
      {own && <Icon icon={UserIcon} size={12} />}
      {badgeText(collision)}
    </Badge>
  );
  return (
    <motion.span
      className="inline-flex"
      initial={calm ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.15, ease: EASE_OUT, delay: calm ? 0 : delay + index * STAGGER_S }}
    >
      {focusable ? (
        <Tooltip>
          <TooltipTrigger delay={TIP_DELAY_MS} render={badge({ render: <button type="button" /> })} />
          <TooltipContent>{OWN_TEXT}</TooltipContent>
        </Tooltip>
      ) : (
        badge()
      )}
    </motion.span>
  );
}

/** The badges under a change set's row: one per collision, the other change's `head_ref` beside it. Nothing when it has none. */
export function RowBadges({ data, set }: { data: TeamLayerData; set: TeamChangeSet }) {
  const rows = collisionsOf(data, set.id);
  if (rows.length === 0) return null;
  return (
    <span className="team-badges" data-testid="team-badges">
      {rows.map(({ collision, other }, i) => (
        <span key={`${collision.a}|${collision.b}`} className="team-badge-pair">
          <TierBadge collision={collision} index={i} name={badgeName(collision, other.head_ref)} />
          <code className="team-with" aria-hidden="true">
            {other.head_ref}
          </code>
        </span>
      ))}
    </span>
  );
}

/** The shared node names of a collision: up to 3, then `and <n> more`. */
function Shared({ collision }: { collision: TeamCollision }) {
  const { names, more } = sharedText(collision);
  return (
    <span className="team-coll-shared">
      Shared:{" "}
      {names.map((n, i) => (
        // A node name can repeat (two files of one name), so the place in the list is part of the key.
        // biome-ignore lint/suspicious/noArrayIndexKey: names are not unique and the list never reorders
        <span key={`${n}-${i}`}>
          {i > 0 && ", "}
          <code>{n}</code>
        </span>
      ))}
      {more > 0 ? ` and ${more} more` : ""}
    </span>
  );
}

/**
 * `Land first: <owner>'s <head_ref>`, with the reason (`it is upstream`, `smaller blast radius` or `opened first`) as
 * text under it, as the line's title and as a visually hidden suffix `, <reason>`. Plain text: the owner and the ref
 * come from teammates, so they are React text and a code span. The arrow is decorative; the words carry the advice.
 * It fades in with its row over 150 ms (the row's own delay); with reduced motion it is there at once.
 */
function LandFirstLine({ landFirst, delay, calm }: { landFirst: LandFirst; delay: number; calm: boolean }) {
  return (
    <motion.span
      className="team-coll-land"
      title={landFirst.reason}
      initial={calm ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: calm ? 0 : 0.15, ease: EASE_OUT, delay: calm ? 0 : delay }}
    >
      <span className="team-coll-land-icon">
        <Icon icon={ArrowUp01Icon} size={14} />
      </span>
      <span className="team-coll-land-text" data-testid="land-first">
        Land first: {landFirst.owner}&apos;s <code>{landFirst.head_ref}</code>
        <span className="sr-only">, {landFirst.reason}</span>
      </span>
      <span className="team-coll-reason" aria-hidden="true" data-testid="land-first-reason">
        {landFirst.reason}
      </span>
    </motion.span>
  );
}

/**
 * The picked change set's `Collisions` section, the first thing under its row: a collapsible list (open at first) of the
 * change sets it collides with. A row is a button and Enter picks the other change set. With none, one quiet line.
 */
export function CollisionSection({
  data,
  set,
  onPick,
}: {
  data: TeamLayerData;
  set: TeamChangeSet;
  onPick: (id: string) => void;
}) {
  const rows = collisionsOf(data, set.id);
  const calm = useReducedMotion() ?? false;
  return (
    <Collapsible defaultOpen className="team-collapsible" data-testid="team-collisions">
      <h4 className="team-detail-title team-coll-head">
        <CollapsibleTrigger className="team-coll-trigger">
          <span>
            Collisions <span className="count">{rows.length}</span>
          </span>
          <Icon icon={ArrowDown01Icon} size={14} />
        </CollapsibleTrigger>
      </h4>
      <CollapsibleContent className="team-coll-panel">
        {rows.length === 0 ? (
          <p className="team-quiet">No collisions with other open changes</p>
        ) : (
          <ul className="team-coll-list">
            {rows.map(({ collision, other }, i) => {
              const landFirst = landFirstOf(collision, [set, other]);
              const row = (
                <button
                  type="button"
                  className="team-coll"
                  aria-label={collisionLine(collision, other, landFirst)}
                  onClick={() => onPick(other.id)}
                >
                  <span className="team-coll-line">
                    <TierBadge collision={collision} index={0} delay={0} />
                    <span>
                      {" with "}
                      <code>{other.head_ref}</code>
                      {" by "}
                      {other.owner}
                    </span>
                  </span>
                  <Shared collision={collision} />
                  {landFirst !== undefined && (
                    <LandFirstLine landFirst={landFirst} delay={i * STAGGER_S} calm={calm} />
                  )}
                </button>
              );
              return (
                <motion.li
                  key={`${collision.a}|${collision.b}`}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ duration: 0.15, ease: EASE_OUT, delay: i * STAGGER_S }}
                >
                  {collision.own === true ? (
                    <Tooltip>
                      <TooltipTrigger delay={TIP_DELAY_MS} render={row} />
                      <TooltipContent>{OWN_TEXT}</TooltipContent>
                    </Tooltip>
                  ) : (
                    row
                  )}
                </motion.li>
              );
            })}
          </ul>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
