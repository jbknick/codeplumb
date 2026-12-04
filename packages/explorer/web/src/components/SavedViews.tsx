import { useState } from "react";
import { api } from "../api.ts";
import { uniqueId, viewFromRoute } from "../curation.ts";
import { useOverlay } from "../overlayStore.ts";
import { emptyRoute } from "../route.ts";
import { useStore } from "../store.tsx";
import { rememberView, useTeamViews } from "../teamViewsStore.ts";
import { NameDialog } from "./NameDialog.tsx";
import Dialog from "./smoothui/dialog/index.tsx";
import { TeamViewsMenu } from "./TeamViewsMenu.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";

/**
 * Inline Saved views footer of the floating SideNav: lists personal views with `Local` tags (or merged personal +
 * team views when a team cache is present), a plum `Save` action, and `Reset curation…` when curated.
 */
export function SavedViews() {
  const { state, view, navigate, writeOverlay } = useStore();
  const overlay = useOverlay();
  const { data: team, loadedAt } = useTeamViews();
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  if (!overlay) return null;

  const route = state.route;
  const hasCuration =
    overlay.labels.length > 0 ||
    overlay.hidden.length > 0 ||
    overlay.groups.length > 0 ||
    overlay.views.length > 0;

  const onPickLocal = (id: string) => {
    const picked = overlay.views.find((v) => v.id === id);
    if (picked) navigate({ ...emptyRoute, view: picked.spec.view, saved: picked.id });
  };
  const onPickMerged = (id: string) => {
    const picked = team?.views.find((v) => v.id === id);
    if (!picked) return;
    rememberView(id);
    navigate({ ...emptyRoute, view: picked.spec.view, saved: picked.id });
  };
  const save = (name: string) => {
    const id = uniqueId(name, [...overlay.views.map((v) => v.id), ...(team?.views.map((v) => v.id) ?? [])]);
    if (id === null || view === null)
      return Promise.reject(new Error("A view name needs at least one letter or digit."));
    return writeOverlay(() =>
      api.putView(
        viewFromRoute(id, name, { view, level: route.level, focus: route.focus, filters: route.filters }),
      ),
    ).then(() => navigate({ saved: id }));
  };
  const reset = async () => {
    setResetError(null);
    try {
      await writeOverlay(() => api.resetOverlay());
      setResetting(false);
      if (route.saved) navigate({ saved: null });
    } catch (err) {
      setResetError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="side-nav-saved" aria-label="Saved views" data-testid="saved-views">
      <div className="side-nav-section-head">
        <span>Saved views</span>
        <span className="side-nav-section-actions">
          {hasCuration && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="side-nav-action side-nav-action--muted"
              aria-label="Reset curation…"
              title="Remove all names, hidden items, groups, and saved views"
              onClick={() => {
                setResetError(null);
                setResetting(true);
              }}
            >
              Reset
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="side-nav-action"
            aria-label="Save view"
            title="Save the current level, focus, and filters"
            data-saved-views-focus={route.saved ? undefined : "true"}
            onClick={() => setSaving(true)}
          >
            Save
          </Button>
        </span>
      </div>

      {team ? (
        <TeamViewsMenu team={team} loadedAt={loadedAt} current={route.saved} onPick={onPickMerged} />
      ) : overlay.views.length > 0 ? (
        <ul className="saved-inline-list" aria-label="Personal saved views">
          {overlay.views.map((v) => {
            const active = route.saved === v.id;
            return (
              <li key={v.id} className="saved-inline-row">
                <button
                  type="button"
                  className="saved-inline-item"
                  aria-current={active ? "true" : undefined}
                  data-saved-view-id={v.id}
                  data-saved-views-focus={active ? "true" : undefined}
                  title={v.name}
                  onClick={() => onPickLocal(v.id)}
                >
                  <span className="saved-inline-name">{v.name}</span>
                  <Badge variant="secondary" className="saved-tag" aria-hidden="true">
                    Local
                  </Badge>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="saved-inline-empty">No saved views yet</p>
      )}

      <NameDialog
        open={saving}
        title="Save view"
        description="Saves the level, focus and filters of this picture. Names, hidden parts and groups apply to every view."
        confirm="Save"
        onClose={() => setSaving(false)}
        onSubmit={save}
      />
      <Dialog
        open={resetting}
        onOpenChange={(next) => {
          if (!next) setResetting(false);
        }}
        title="Reset curation"
        description="This removes every name, hidden part, group and saved view. It cannot be undone."
        showCloseButton={false}
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setResetting(false)}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" onClick={() => void reset()}>
              Reset
            </Button>
          </>
        }
      >
        {resetError && (
          <p className="notice" role="alert">
            {resetError}
          </p>
        )}
      </Dialog>
    </section>
  );
}
