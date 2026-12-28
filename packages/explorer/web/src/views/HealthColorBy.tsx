// The "Color by" control of the project map's filter panel.
import { Loading03Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Button } from "../components/ui/button.tsx";
import { NativeSelect, NativeSelectOption } from "../components/ui/native-select.tsx";
import { HEALTH_CHOICES, isHealthChoice } from "../health.ts";
import { healthStore, useHealth } from "../healthStore.ts";
import { useStore } from "../store.tsx";
import "./health.css";

export function HealthColorBy() {
  const { navigate } = useStore();
  const { choice, data, loading, failed } = useHealth();
  const reading = choice !== null && loading && !data;
  return (
    <section className="filter-group" aria-label="Health colors">
      <div className="health-control">
        <label htmlFor="health-color-by">Color by</label>
        <NativeSelect
          id="health-color-by"
          size="sm"
          value={choice ?? "none"}
          // `aria-disabled`, not `disabled`: the select keeps the focus while the numbers load.
          aria-disabled={reading}
          aria-busy={reading}
          onChange={(e) => {
            if (reading) return;
            healthStore.clearFailure();
            navigate({ health: isHealthChoice(e.target.value) ? e.target.value : null });
          }}
        >
          <NativeSelectOption value="none">None</NativeSelectOption>
          {Object.entries(HEALTH_CHOICES).map(([id, c]) => (
            <NativeSelectOption key={id} value={id}>
              {c.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {reading && (
          <HugeiconsIcon
            icon={Loading03Icon}
            size={14}
            role="status"
            aria-label="Loading health numbers"
            className="animate-spin motion-reduce:animate-none"
          />
        )}
      </div>
      {failed && (
        <div className="health-error" role="alert">
          <span>Health numbers could not be read.</span>
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              healthStore.clearFailure();
              navigate({ health: failed });
              document.getElementById("health-color-by")?.focus();
            }}
          >
            Try again
          </Button>
        </div>
      )}
    </section>
  );
}
