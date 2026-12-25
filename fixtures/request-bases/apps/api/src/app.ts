import { Hono } from "hono";

// The same user routes under two prefixes: a call that only knows its path cannot tell them apart.
const users = new Hono();
users.get("/users", (c) => c.json([]));
users.get("/users/:id", (c) => c.json({}));
users.post("/users", (c) => c.json({}));

const legacy = new Hono();
legacy.get("/users", (c) => c.json([]));
legacy.get("/users/:id", (c) => c.json({}));
legacy.post("/users", (c) => c.json({}));
legacy.get("/reports", (c) => c.json([]));

const orders = new Hono();
orders.get("/orders", (c) => c.json([]));

export const app = new Hono();
app.get("/health", (c) => c.text("ok"));
app.route("/api", users);
app.route("/api", orders);
app.route("/v1", legacy);
