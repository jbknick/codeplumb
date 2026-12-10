const path = require("node:path");
const helper = require("./cjs-helper.cjs");

if (!path) return;

function join(a, b) {
  return helper.clean(path.join(a, b));
}

module.exports = { join };
