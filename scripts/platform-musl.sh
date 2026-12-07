#!/bin/sh
# Linux musl check (issue #23): installs the release npm tarball in node:26-alpine, once per CPU architecture, and
# prints what loaded and what was skipped. Needs docker and `pnpm build && pnpm release:pack` first. Publishes nothing.
#   scripts/platform-musl.sh                run linux/arm64 and linux/amd64
#   scripts/platform-musl.sh linux/arm64    run one platform
# The container half of this file is the `--inside` branch below; it only reads the fixtures and the tarball (mounted
# read-only) and is thrown away with the container.
set -u

if [ "${1:-}" = "--inside" ]; then
  TGZ=$(ls /dist/codeplumb-npm-*.tgz)
  export CODEPLUMB_DATA_DIR=/root/.codeplumb/data
  section() { printf '\n## %s\n' "$*"; }

  section "environment"
  printf 'arch=%s node=%s alpine=%s\n' "$(uname -m)" "$(node -v)" "$(cat /etc/alpine-release)"
  printf 'libc: %s\n' "$(ldd 2>&1 | head -1)"

  # 1. Every native package at the pinned version, installed with --ignore-scripts (nothing compiles), then loaded.
  section "1. native packages, pinned versions, no install scripts"
  mkdir /n && cd /n || exit 1
  tar xzOf "$TGZ" package/deps/core/package.json >/tmp/core.json
  node -e '
    const d = JSON.parse(require("fs").readFileSync("/tmp/core.json", "utf8")).dependencies;
    require("fs").writeFileSync("/n/package.json", JSON.stringify({ name: "n", private: true, dependencies: d }));
    console.log(Object.entries(d).map(([k, v]) => k + "@" + v).join(" "));'
  npm install --ignore-scripts --no-audit --no-fund >/tmp/n.log 2>&1 && echo "npm install --ignore-scripts: ok" || { echo "npm install --ignore-scripts: FAILED"; tail -5 /tmp/n.log; }
  cat >/n/load.cjs <<'EOF'
const r = (f) => { try { return f(); } catch (e) { return "FAIL " + String(e.message).split("\n")[0]; } };
const out = (k, v) => console.log(`${k.padEnd(28)} ${v}`);
const fs = require("fs");
out("better-sqlite3", r(() => {
  const D = require("better-sqlite3");
  const v = new D(":memory:").prepare("select sqlite_version() v").get().v;
  const dir = require.resolve("better-sqlite3/package.json").replace("package.json", "prebuilds");
  return `ok sqlite ${v}; prebuild: ${fs.readdirSync(dir).filter((f) => f.startsWith("linuxmusl-" + process.arch)).join(",")}`;
}));
out("sqlite-vec", r(() => {
  const D = require("better-sqlite3");
  const db = new D(":memory:");
  require("sqlite-vec").load(db);
  return "ok vec_version " + db.prepare("select vec_version() v").get().v;
}));
out("@ast-grep/napi", r(() => {
  const n = require("@ast-grep/napi");
  const root = n.parse(n.Lang.TypeScript, "function f() { return 1 }").root();
  const pkg = fs.readdirSync("/n/node_modules/@ast-grep").filter((p) => p.startsWith("napi-"));
  return `ok parse kind=${root.kind()}; platform package: ${pkg.join(",")}`;
}));
out("oxc-parser", r(() => {
  const p = require("oxc-parser");
  const res = p.parseSync("a.ts", "export const a: number = 1;");
  const pkg = fs.readdirSync("/n/node_modules/@oxc-parser");
  return `ok body=${res.program.body.length}; platform package: ${pkg.join(",")}`;
}));
out("oxc-resolver", r(() => {
  const { ResolverFactory } = require("oxc-resolver");
  new ResolverFactory({}).sync("/n", "./package.json");
  const pkg = fs.readdirSync("/n/node_modules/@oxc-resolver");
  return `ok resolve; platform package: ${pkg.join(",")}`;
}));
const langs = { "lang-go": "go", "lang-java": "java", "lang-python": "python", "lang-csharp": "csharp", "lang-rust": "rust" };
const napi = require("@ast-grep/napi");
const reg = {};
for (const [pkg, name] of Object.entries(langs)) reg[name] = require("/n/node_modules/@ast-grep/" + pkg);
const regResult = r(() => { napi.registerDynamicLanguage(reg); return "ok"; });
out("registerDynamicLanguage", regResult + " (one call, all five packs)");
const src = { go: "package a\nfunc F() {}", java: "class A { void f() {} }", python: "def f(): pass", csharp: "class A { void F() {} }", rust: "fn f() {}" };
for (const [pkg, name] of Object.entries(langs)) {
  out("@ast-grep/" + pkg, r(() => {
    const so = fs.readdirSync("/n/node_modules/@ast-grep/" + pkg + "/prebuilds").filter((d) => d.includes("Linux-" + (process.arch === "x64" ? "X64" : "ARM64")));
    return `ok parse kind=${napi.parse(name, src[name]).root().kind()}; parser.so from ${so.join(",")} (no musl-named directory)`;
  }));
}
EOF
  node /n/load.cjs
  echo "sqlite-vec shared library: $(ls /n/node_modules/sqlite-vec-linux-*/vec0.so 2>/dev/null)"
  ldd /n/node_modules/sqlite-vec-linux-*/vec0.so 2>&1 | head -4

  # 2. The product's own first-run install on a bare image: npm ci with install scripts on.
  fixtures="pnpm-turbo go-basic java-basic python-basic csharp-basic rust-basic clojure-basic"
  prep() { rm -rf /w && mkdir /w && cd /w && npm init -y >/dev/null && npm install "$TGZ" >/tmp/w.log 2>&1 || { echo "npm install tarball FAILED"; tail -5 /tmp/w.log; }; }
  mkrepo() {
    rm -rf "/r/$1" && mkdir -p /r && cp -R "/fx/$1" "/r/$1" && cd "/r/$1" || return 1
    git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm init
  }
  runall() {
    for f in $fixtures; do
      mkrepo "$f" || continue
      printf '\n$ codeplumb init   (fixtures/%s)\n' "$f"
      /w/node_modules/.bin/codeplumb init >/tmp/init.out 2>/tmp/init.err
      echo "exit=$?"; cat /tmp/init.out | head -14; echo "stderr:"; sort -u /tmp/init.err | head -12
    done
  }
  apk add --no-cache git >/dev/null 2>&1 && echo "apk add git: ok (the fixtures are copied into git repos, as materializeFixture does)"
  section "2. product install on the bare image (node:26-alpine, no compiler): codeplumb init"
  prep
  mkrepo pnpm-turbo
  /w/node_modules/.bin/codeplumb init >/tmp/init.out 2>/tmp/init.err
  echo "exit=$?"; head -5 /tmp/init.out; echo "stderr:"; head -5 /tmp/init.err
  echo "deps.log (head):"; grep -E "npm error (command|code)|gyp ERR! stack" "$CODEPLUMB_DATA_DIR/logs/deps.log" | sort -u | head -6

  # 3. The same install with the toolchain npm's implicit `node-gyp rebuild` of better-sqlite3 asks for.
  section "3. product install with python3 make g++ added (npm compiles better-sqlite3 at install; runtime loads the shipped prebuild)"
  apk add --no-cache python3 make g++ >/tmp/apk.log 2>&1 && echo "apk add python3 make g++: ok" || { echo "apk add FAILED"; tail -3 /tmp/apk.log; }
  rm -rf "$CODEPLUMB_DATA_DIR"
  runall
  echo; echo "data dir deps:"; ls "$CODEPLUMB_DATA_DIR/deps" 2>/dev/null

  section "4. codeplumb search (fixtures/pnpm-turbo)"
  cd /r/pnpm-turbo && /w/node_modules/.bin/codeplumb search slugify 2>&1 | head -8; echo "exit=$?"
  cd /r/go-basic && /w/node_modules/.bin/codeplumb search main 2>&1 | head -5

  section "5. precise mode (SCIP) on pnpm-turbo"
  cd /r/pnpm-turbo
  echo "fallback, index file missing:"
  /w/node_modules/.bin/codeplumb index --scip /r/missing.scip >/tmp/p.out 2>/tmp/p.err; echo "exit=$?"; sort -u /tmp/p.err | head -3
  echo "indexers (npm install, no scripts changed):"
  for p in @sourcegraph/scip-typescript @sourcegraph/scip-python; do
    npm view "$p" version >/dev/null 2>&1 || { echo "$p: not on registry"; continue; }
    mkdir -p "/s/$p" && (cd "/s/$p" && npm init -y >/dev/null && npm install "$p" >/tmp/s.log 2>&1) && echo "$p: installed" || echo "$p: install FAILED ($(tail -1 /tmp/s.log | cut -c1-120))"
  done
  if [ -x /s/@sourcegraph/scip-typescript/node_modules/.bin/scip-typescript ]; then
    cd /r/pnpm-turbo && /s/@sourcegraph/scip-typescript/node_modules/.bin/scip-typescript index --infer-tsconfig --output /r/index.scip >/tmp/scip.out 2>&1; echo "scip-typescript index exit=$?"; head -12 /tmp/scip.out | cut -c1-200
    if [ -s /r/index.scip ]; then /w/node_modules/.bin/codeplumb index --scip /r/index.scip 2>&1 | grep -E "scip" | head -3; fi
  fi
  exit 0
fi

DIR=$(cd "$(dirname "$0")/.." && pwd)
PLATFORMS=${1:-"linux/arm64 linux/amd64"}
IMAGE=node:26-alpine
ls "$DIR"/dist/codeplumb-npm-*.tgz >/dev/null 2>&1 || { echo "run pnpm build && pnpm release:pack first" >&2; exit 1; }
for p in $PLATFORMS; do
  docker pull --platform "$p" "$IMAGE" >/dev/null || exit 1
  echo "# $p  image: $(docker image inspect "$IMAGE" --format '{{index .RepoDigests 0}}')  tarball: $(cd "$DIR/dist" && ls codeplumb-npm-*.tgz)"
  docker run --rm --platform "$p" \
    -v "$DIR/dist:/dist:ro" -v "$DIR/fixtures:/fx:ro" -v "$DIR/scripts/platform-musl.sh:/platform-musl.sh:ro" \
    "$IMAGE" sh /platform-musl.sh --inside
done
