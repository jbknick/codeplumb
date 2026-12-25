import { Hono } from "hono";

export function createOrders() {
  const app = new Hono();
  app.get("/open", (c) => c.text("open"));
  app.post("/", (c) => c.text("placed"));
  return app;
}
