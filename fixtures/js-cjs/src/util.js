const { clean, twice } = require("./helper");
const helper = require("./helper");

function join(a, b) {
  return clean(a + b) + twice(b) + helper.clean(a);
}

module.exports = { join };
