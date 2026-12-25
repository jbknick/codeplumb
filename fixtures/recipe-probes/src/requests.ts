// http-request: positives on lines 8 to 13; negatives on the lines after.
declare const base: string;
declare const key: string;
declare const api: any;
declare const map: Map<string, number>;

fetch(`${base}/users`);
api.get(base + "/items");
api.post("/orders", {});
fetch("https://example.test/health");
api.delete(`${base}/orders/1`);
log(`${base}/me`);

map.get("k");
api.get(key);
api.get("users");
fetch(`/${key}`);
fetch("a" + "/b");
