import { Hono } from "hono";

const app = new Hono();

app.get("/daily", (c) => c.text("daily"));

export const reportsApi = app;
