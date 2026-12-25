import { Hono } from "hono";

export const app = new Hono();
app.get("/api/users", (c) => c.json([]));
