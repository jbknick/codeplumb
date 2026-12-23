import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { dependencyOfModule, verbOf } from "./probes-langs.js";
import { makeRepo, pathsFor } from "./testkit.js";

const here = dirname(fileURLToPath(import.meta.url));

async function sitesOf(files: Record<string, string>) {
  const repo = await makeRepo(files);
  const paths = pathsFor(repo.dir);
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath);
  try {
    return store.db
      .prepare(
        `SELECT file_id, probe, shape_key, dependency, start_line FROM recipe_sites
         WHERE layer = 'main' ORDER BY file_id, start_line, probe`,
      )
      .all()
      .map((r) => {
        const row = r as Record<string, string | number>;
        return {
          file: String(row.file_id).replace(/^file:[^:]*:/, ""),
          probe: String(row.probe),
          key: String(row.shape_key),
          dependency: String(row.dependency),
          line: Number(row.start_line),
        };
      });
  } finally {
    store.close();
  }
}

/** The probes of `file`, one `probe@line` each. */
const of = (rows: Awaited<ReturnType<typeof sitesOf>>, file: string) =>
  rows.filter((r) => r.file === file).map((r) => `${r.probe}@${r.line}`);

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

describe("Java probes", () => {
  it("finds each kind and nothing in the near misses or test files", async () => {
    const source = lines(
      "package app;",
      "import org.jooq.DSLContext;",
      '@RequestMapping("/users")',
      "public class Users {",
      '  @GetMapping("/{id}")',
      "  User get() { return null; }",
      "  @PostMapping",
      "  void add() {}",
      "  void wire() {",
      '    app.get("/health", this::health);',
      '    bus.subscribe("user.created", this::onCreated);',
      '    DSLContext.selectFrom("x");',
      '    var q = "select * from users";',
      "  }",
      '  @Subscribe("order.paid")',
      "  void paid() {}",
      "}",
    );
    const none = lines(
      "package app;",
      "public class Plain {",
      "  @Override",
      '  @Produces("application/json")',
      "  void run() {",
      '    map.get("key");',
      '    bus.on("/not/a/name", this::x);',
      '    bus.on("name", "text");',
      '    repo.findById("select a name");',
      "  }",
      "}",
    );
    const rows = await sitesOf({
      "pom.xml":
        "<project><artifactId>app</artifactId><dependencies><dependency><artifactId>jooq</artifactId></dependency></dependencies></project>",
      "src/main/java/app/Users.java": source,
      "src/main/java/app/Plain.java": none,
      "src/test/java/app/UsersTest.java": source,
    });
    expect(of(rows, "src/main/java/app/Users.java")).toEqual([
      "http-decorator@3",
      "http-decorator@5",
      "http-decorator@7",
      "http-call@10",
      "message-handler@11",
      "access-call@12",
      "sql-text@13",
      "message-handler@15",
    ]);
    expect(rows.find((r) => r.probe === "access-call")?.dependency).toBe("jooq");
    expect(of(rows, "src/main/java/app/Plain.java")).toEqual([]);
    expect(of(rows, "src/test/java/app/UsersTest.java")).toEqual([]);
  });
});

describe("Python probes", () => {
  it("finds each kind and nothing in the near misses or test files", async () => {
    const source = lines(
      "import datalib",
      '@router.get("/users/{id}")',
      "def get_user(id):",
      "    pass",
      '@bus.on("user.created")',
      "def created(event):",
      "    pass",
      "urlpatterns = [",
      '    path("users/<int:pk>/", views.detail),',
      '    path("", views.index),',
      "]",
      'server.register("textDocument/hover", hover)',
      "datalib.query(User)",
      'QUERY = """',
      "select * from users",
      '"""',
    );
    const none = lines(
      '@mock.patch("app.client.Client")',
      "def run(m):",
      '    cache.get("key")',
      '    os.path.join("a", "b")',
      '    log.on("changed", "text")',
      '    open(path("a.txt"))',
    );
    const rows = await sitesOf({
      "pyproject.toml": '[project]\nname = "app"\ndependencies = ["datalib"]\n',
      "app/urls.py": source,
      "app/plain.py": none,
      "app/test_urls.py": source,
    });
    expect(of(rows, "app/urls.py")).toEqual([
      "http-decorator@2",
      "message-handler@5",
      "http-call@9",
      "http-call@10",
      "message-handler@12",
      "access-call@13",
      "sql-text@14",
    ]);
    expect(of(rows, "app/plain.py")).toEqual([]);
    expect(of(rows, "app/test_urls.py")).toEqual([]);
  });
});

describe("C# probes", () => {
  it("finds each kind and nothing in the near misses or test files", async () => {
    const source = lines(
      "using DataLib;",
      '[Route("api/[controller]")]',
      "public class Users {",
      '  [HttpGet("{id}")]',
      "  public void Get() {}",
      "  [HttpPost]",
      "  public void Add() {}",
      "  void Wire() {",
      '    app.MapGet("/health", Health);',
      '    app.MapGroup("/api");',
      '    hub.On<string>("Msg", s => s);',
      "    DataLib.Query(x);",
      '    var q = @"select * from users";',
      "  }",
      "}",
    );
    const none = lines(
      "public class Plain {",
      '  [Obsolete("use the other")]',
      "  void Run() {",
      '    cache.Get("key");',
      '    hub.On("/path", Handle);',
      "  }",
      "}",
    );
    const rows = await sitesOf({
      "App.csproj":
        '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../DataLib/DataLib.csproj" /></ItemGroup></Project>',
      "Users.cs": source,
      "Plain.cs": none,
      "UsersTests.cs": source,
    });
    expect(of(rows, "Users.cs")).toEqual([
      "http-decorator@2",
      "http-decorator@4",
      "http-decorator@6",
      "http-call@9",
      "http-call@10",
      "message-handler@11",
      "access-call@12",
      "sql-text@13",
    ]);
    expect(of(rows, "Plain.cs")).toEqual([]);
    expect(of(rows, "UsersTests.cs")).toEqual([]);
  });
});

describe("Rust probes", () => {
  it("finds each kind and nothing in the near misses or test files", async () => {
    const source = lines(
      "use datalib::prelude::*;",
      '#[get("/users/{id}")]',
      "async fn get_user() {}",
      '#[command("run")]',
      "fn run_command() {}",
      "fn router() {",
      '    Router::new().route("/users", get(list)).nest("/api", api::router());',
      '    server.on("ping", handle);',
      "    datalib::insert_into(users);",
      '    let q = r#"select * from users"#;',
      "}",
    );
    const none = lines(
      "#[tokio::main]",
      "async fn main() {",
      '    println!("/tmp");',
      '    map.get("key");',
      '    server.on("/path", handle);',
      "}",
    );
    const rows = await sitesOf({
      "Cargo.toml": '[package]\nname = "app"\n[dependencies]\ndatalib = "1"\n',
      "src/lib.rs": source,
      "src/main.rs": none,
      "tests/api.rs": source,
    });
    expect(of(rows, "src/lib.rs")).toEqual([
      "http-decorator@2",
      "message-handler@4",
      // The two calls of line 7 are one site: a site is one (probe, line).
      "http-call@7",
      "message-handler@8",
      "access-call@9",
      "sql-text@10",
    ]);
    expect(of(rows, "src/main.rs")).toEqual([]);
    expect(of(rows, "tests/api.rs")).toEqual([]);
  });
});

describe("Clojure probes", () => {
  it("finds each kind, one message shape per multimethod, and nothing in data, near misses or tests", async () => {
    const source = lines(
      "(ns app.server",
      "  (:require [jsonrpc.server :as server]",
      "            [datalib.core :as db :refer [insert!]]))",
      '(defmethod server/receive-request "shop/list" [_ _ p] p)',
      '(defmethod jsonrpc.server/receive-request "shop/get" [_ _ p] p)',
      "(defmethod server/receive-request :shop/add [_ _ p] p)",
      "(def routes",
      '  (context "/api" []',
      '    (GET "/users" [] list-users)))',
      '(def table ["/users/:id" {:get show}])',
      "(db/query ds)",
      "(insert! ds :users row)",
      '(def q "select * from users")',
    );
    const none = lines(
      "(ns app.plain)",
      "(defmethod area Square [s] 1)",
      "(defmethod print-method String [s w] nil)",
      '(def data \'(GET "/x" []))',
      '(get m "/x")',
      '(def paths ["/tmp" "/var"])',
    );
    const rows = await sitesOf({
      "deps.edn": '{:deps {org/jsonrpc {:mvn/version "1"} org/datalib {:mvn/version "1"}}}\n',
      "src/app/server.clj": source,
      "src/app/plain.clj": none,
      "src/app/server_test.clj": source,
    });
    expect(of(rows, "src/app/server.clj")).toEqual([
      "message-handler@4",
      "message-handler@5",
      "message-handler@6",
      "http-call@8",
      "http-call@9",
      "http-call@10",
      "access-call@11",
      "access-call@12",
      "sql-text@13",
    ]);
    const messages = rows.filter((r) => r.probe === "message-handler");
    expect(new Set(messages.map((r) => r.key)).size).toBe(1);
    expect(messages[0]?.dependency).toBe("org/jsonrpc");
    expect(of(rows, "src/app/plain.clj")).toEqual([]);
    expect(of(rows, "src/app/server_test.clj")).toEqual([]);
  });
});

describe("the TypeScript and Go probes", () => {
  // Approved recipes name shape keys and report drift when the sites of a shape move, so these must not change.
  it("give the same sites and shape keys as before the other languages were probed", async () => {
    const root = join(here, "../../../../fixtures/recipe-probes");
    const tree: Record<string, string> = {};
    const read = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) read(p);
        else tree[relative(root, p).split("\\").join("/")] = readFileSync(p, "utf8");
      }
    };
    read(root);
    const rows = await sitesOf(tree);
    const digest = (ext: string): string =>
      createHash("sha256")
        .update(
          rows
            .filter((r) => r.file.endsWith(ext))
            .map((r) => `${r.file}:${r.line}:${r.probe}:${r.dependency}:${r.key}`)
            .join("\n"),
        )
        .digest("hex");
    expect({ ts: digest(".ts"), go: digest(".go") }).toEqual({
      ts: "66de2d48459c1fe416f62003712f64f0a2b2156b99a3ef8fbdd1a9e900566a30",
      go: "d73d3f5e943673c3ea69045e78179a9631c8110416aefde5474d128e09979bf7",
    });
  });
});

describe("names", () => {
  it("reads the verb out of a route name", () => {
    expect(["GetMapping", "HttpGet", "MapGet", "get", ":get", "RequestMethod.GET"].map(verbOf)).toEqual(
      Array(6).fill("get"),
    );
  });

  it("matches a module to a declared dependency, or to none", () => {
    expect(dependencyOfModule("ring.util.response", ["ring/ring-core"])).toBe("ring/ring-core");
    expect(dependencyOfModule("clojure.tools.logging", ["org.clojure/tools.logging"])).toBe(
      "org.clojure/tools.logging",
    );
    expect(dependencyOfModule("java.util", ["jooq"])).toBeNull();
  });
});
