import { type LinterSuggestionResult, suggestLinters } from "@codeplumb/core";
import { EXIT_OK, resolveCliPaths, writeStdout } from "./shared.js";

/** Plain-text output for `codeplumb rules suggest`. Never executes any install command. */
export function rulesSuggestText(result: LinterSuggestionResult): string {
  if (result.suggestions.length === 0) {
    return "No additional linters or plugins suggested for the detected languages.\n";
  }
  const lines = [`Suggested linters/plugins (languages: ${result.languages.join(", ")}):`];
  for (const s of result.suggestions) {
    const installLine = s.install ? s.install.command.join(" ") : (s.manual ?? "manual setup");
    lines.push(`  - ${s.id} (${s.langs.join(", ")}): ${s.purpose}`);
    lines.push(`    docs: ${s.url}`);
    lines.push(`    install: ${installLine}`);
  }
  return `${lines.join("\n")}\n`;
}

export function runRulesSuggest(opts: { json?: boolean }): number {
  const root = resolveCliPaths({}).root;
  const result = suggestLinters(root);
  writeStdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : rulesSuggestText(result));
  return EXIT_OK;
}
