import { Hono } from "hono";

// Two different routers behind one call: the mount cannot say which one it is.
export function createPicked(first: boolean) {
  const a = new Hono();
  a.get("/a", (c) => c.text("a"));
  const b = new Hono();
  b.get("/b", (c) => c.text("b"));
  return first ? a : b;
}

// The router comes in as a parameter, which is out of scope.
export function createInvoices(app: Hono) {
  app.get("/open", (c) => c.text("invoices"));
  return app;
}
