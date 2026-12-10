function clean(p) {
  return p.replace(/\\/g, "/");
}

function twice(p) {
  return clean(clean(p));
}

module.exports = { clean, twice };
