import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { admin } from "./admin";
import { getOrder, listOrders } from "./orders";

export const app = new OpenAPIHono();

// Inline: the route is the first argument of .openapi(...).
app.openapi(
  createRoute({
    method: "get",
    path: "/users",
    responses: { 200: { description: "Users" } },
  }),
  (c) => c.json([]),
);

// Declared apart and registered in the same file.
const getUser = createRoute({
  method: "get",
  path: "/users/{id}",
  request: { params: z.object({ id: z.string() }) },
  responses: { 200: { description: "A user" } },
});
app.openapi(getUser, (c) => c.json({}));

const createUser = createRoute({
  method: "post",
  path: "/users",
  responses: { 201: { description: "Created" } },
});
app.openapi(createUser, (c) => c.json({}, 201));

// Declared and never registered: no endpoint.
const unused = createRoute({
  method: "delete",
  path: "/internal/unused",
  responses: { 204: { description: "Never mounted" } },
});

// Declared in orders.ts and registered here.
app.openapi(listOrders, (c) => c.json([]));
app.openapi(getOrder, (c) => c.json({}));

// A validation hook as the third argument, inline and declared apart.
app.openapi(
  createRoute({
    method: "get",
    path: "/users/search",
    responses: { 200: { description: "Matches" } },
  }),
  (c) => c.json([]),
  (result, c) => (result.success ? undefined : c.json({ ok: false }, 400)),
);
const updateUser = createRoute({
  method: "put",
  path: "/users/{id}",
  responses: { 200: { description: "Updated" } },
});
app.openapi(updateUser, (c) => c.json({}), (result, c) => (result.success ? undefined : c.json({ ok: false }, 400)));

// A plain route next to the OpenAPI ones.
app.get("/health", (c) => c.text("ok"));

app.route("/admin", admin);
export const routes = { unused };
