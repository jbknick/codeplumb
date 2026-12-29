import { describe, expect, it } from "vitest";
import { rulesSuggestText } from "./rulesSuggest.js";

describe("rulesSuggestText", () => {
  it("prints a clear empty message when nothing is suggested", () => {
    expect(rulesSuggestText({ languages: ["typescript"], suggestions: [] })).toContain(
      "No additional linters",
    );
  });

  it("prints docs URL and install command or manual instructions", () => {
    const out = rulesSuggestText({
      languages: ["go", "java"],
      suggestions: [
        {
          id: "golangci-lint",
          tool: "golangci-lint",
          langs: ["go"],
          packages: [{ name: "github.com/golangci/golangci-lint/cmd/golangci-lint", version: "v1.64.5" }],
          purpose: "Go meta-linter.",
          rules: ["errcheck"],
          config_hint: "Add .golangci.yml",
          url: "https://golangci-lint.run/",
          install: {
            command: ["go", "install", "github.com/golangci/golangci-lint/cmd/golangci-lint@v1.64.5"],
            source: "proxy.golang.org",
            needs: ["go"],
          },
        },
        {
          id: "checkstyle",
          tool: "checkstyle",
          langs: ["java"],
          packages: [{ name: "com.puppycrawl.tools:checkstyle", version: "10.21.4" }],
          purpose: "Java checker.",
          rules: ["NeedBraces"],
          config_hint: "Add checkstyle.xml",
          url: "https://checkstyle.org/",
          manual: "Add checkstyle plugin.",
        },
      ],
    });
    expect(out).toContain("https://golangci-lint.run/");
    expect(out).toContain("go install github.com/golangci/golangci-lint/cmd/golangci-lint@v1.64.5");
    expect(out).toContain("https://checkstyle.org/");
    expect(out).toContain("Add checkstyle plugin.");
  });
});
