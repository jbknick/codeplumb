import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ChangeSetSchema,
  CollisionSchema,
  DescriptionsRequestSchema,
  GroupSchema,
  MainSnapshotSchema,
  SavedViewSchema,
  UploadStartSchema,
} from "../packages/protocol/src/index.js";

// docs/TEAM.md lists every field an upload sends. This test reads the protocol's zod schemas and fails when a field
// is missing from its table or a table names a field the schema lacks, so the page cannot drift from the wire format.

const doc = readFileSync(resolve(import.meta.dirname, "../docs/TEAM.md"), "utf8");

/** The page's lines, with those of fenced code blocks left out: an example's heading is not a heading of the page. */
function unfenced(): string[] {
  let fenced = false;
  return doc.split("\n").filter((l) => {
    const fence = l.trimStart().startsWith("```");
    if (fence) fenced = !fenced;
    return !fence && !fenced;
  });
}

/** The first cell of every row of the table under the `###` heading that starts with `heading`. */
function tableFields(heading: string): string[] {
  const lines = unfenced();
  const start = lines.findIndex((l) => l.startsWith("### ") && l.slice(4).startsWith(heading));
  if (start < 0) throw new Error(`docs/TEAM.md has no "### ${heading}" section`);
  const fields: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("#")) break;
    const m = /^\|\s*`([^`]+)`\s*\|/.exec(line);
    if (m?.[1] !== undefined) fields.push(m[1]);
  }
  return fields;
}

/**
 * The top-level keys of an object schema. A key that holds an array of plain objects is documented by one row per
 * element field (`array[].key`) instead of by a row of its own.
 */
function schemaFields(schema: z.ZodType): string[] {
  const out: string[] = [];
  const shape = (schema as unknown as { shape?: Record<string, z.ZodType> }).shape ?? {};
  for (const [key, field] of Object.entries(shape)) {
    let inner: z.ZodType = field;
    while (
      inner instanceof z.ZodOptional ||
      inner instanceof z.ZodNullable ||
      inner instanceof z.ZodDefault
    ) {
      inner = inner.unwrap() as z.ZodType;
    }
    if (inner instanceof z.ZodArray && inner.element instanceof z.ZodObject) {
      for (const sub of Object.keys(inner.element.shape)) out.push(`${key}[].${sub}`);
    } else {
      out.push(key);
    }
  }
  return out;
}

function expectTable(heading: string, expected: string[]): void {
  const documented = tableFields(heading);
  const missing = expected.filter((f) => !documented.includes(f));
  const unknown = documented.filter((f) => !expected.includes(f));
  expect(missing, `fields missing from the "${heading}" table`).toEqual([]);
  expect(unknown, `fields in the "${heading}" table that the schema lacks`).toEqual([]);
  expect(new Set(documented).size, `a field is listed twice in the "${heading}" table`).toBe(
    documented.length,
  );
}

describe("docs/TEAM.md uploaded-fields tables", () => {
  it("lists every field of the begin request", () => {
    const keys = UploadStartSchema.options.flatMap((o) => schemaFields(o));
    // `part` and `of` frame each part and `t` tags each record; the dry run prints them but no schema owns them.
    expectTable("Upload request", [...new Set([...keys, "part", "of", "t"])]);
  });

  it("lists every field of the main snapshot", () => {
    expectTable("Main snapshot", schemaFields(MainSnapshotSchema));
  });

  it("lists every field of the change set", () => {
    expectTable("Change set", schemaFields(ChangeSetSchema));
  });

  it("lists every field of a collision, and the count that travels with them", () => {
    expectTable("Collisions", [...schemaFields(CollisionSchema), "collisions_total"]);
  });

  it("lists every field of the description upload", () => {
    expectTable("Descriptions", schemaFields(DescriptionsRequestSchema));
  });

  it("lists every field of a published group and view", () => {
    expectTable("Shared views and groups", [
      ...new Set([...schemaFields(GroupSchema), ...schemaFields(SavedViewSchema)]),
    ]);
  });

  it("has the nine sections in order", () => {
    const headings = unfenced()
      .filter((l) => l.startsWith("## "))
      .map((l) => l.slice(3));
    expect(headings).toEqual([
      "What joining a team adds",
      "Connect",
      "Collisions in the pull request comment",
      "Callers in other repositories",
      "Gate pull requests in CI",
      "What is uploaded",
      "What is never uploaded",
      "Where state lives",
      "Leaving a team",
    ]);
  });
});
