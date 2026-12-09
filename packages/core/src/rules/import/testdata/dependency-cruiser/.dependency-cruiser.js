/** @type {import('dependency-cruiser').IConfiguration} */
const path = require("node:path");

module.exports = {
  forbidden: [
    { name: "no-circular", severity: "warn", from: {}, to: { circular: true } },
    { name: "no-orphans", severity: "info", from: { orphan: true }, to: {} },
    {
      name: "ui-not-to-db",
      severity: "error",
      from: { path: "^src/ui" },
      to: { path: ["^src/db", "^src/server/.*"] },
    },
    {
      name: "domain-pure",
      severity: "error",
      from: { path: "^src/domain/" },
      to: { path: "^src/(ui|db)/" },
    },
    { name: "no-deprecated", severity: "warn", from: {}, to: { dependencyTypes: ["deprecated"] } },
    { name: "weird", from: { path: "^src/(?=x)" }, to: { path: "^src/ui" } },
  ],
  options: {
    tsConfig: { fileName: path.join(__dirname, "tsconfig.json") },
    doNotFollow: { path: "node_modules" },
  },
};
