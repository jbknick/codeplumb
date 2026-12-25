import { Hono } from "hono";

const app = new Hono();

app.get("/", (c) => c.text("users"));
app.get("/:id", (c) => c.text("user"));

export { app as usersApi };
