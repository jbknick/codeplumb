import { createRoute, z } from "@hono/zod-openapi";

// Declared here and registered in app.ts: a route that is imported.
export const listOrders = createRoute({
  method: "get",
  path: "/orders",
  responses: { 200: { description: "Orders", content: { "application/json": { schema: z.array(z.string()) } } } },
});

export const getOrder = createRoute({
  method: "get",
  path: "/orders/{id}",
  request: { params: z.object({ id: z.string() }) },
  responses: { 200: { description: "An order" } },
});
