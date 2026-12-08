// http-call: positives on lines 6, 7 and 8; negatives on the other calls.
declare const app: any;
declare const map: Map<string, number>;
declare const handler: () => void;

app.get("/users", handler);
app.use("/api", handler);
app.route("GET /items", (c: unknown) => c);

map.get("/x");
app.get("users", handler);
app.listen(3000, handler);
