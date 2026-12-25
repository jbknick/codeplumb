import { Hono } from "hono";

type Env = { Bindings: { DB: string }; Variables: { user: string } };

export const typed = new Hono<{ Bindings: Env["Bindings"]; Variables: Env["Variables"] }>();

typed.get("/list", (c) => c.text("typed"));
typed.post("/", (c) => c.text("created"));
