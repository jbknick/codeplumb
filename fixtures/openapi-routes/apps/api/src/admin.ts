import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";

export const admin = new OpenAPIHono();

const stats = createRoute({
  method: "get",
  path: "/stats",
  responses: { 200: { description: "Stats" } },
});
admin.openapi(stats, (c) => c.json({ users: 1 }));

const purge = createRoute({
  method: "post",
  path: "/purge/{scope}",
  request: { params: z.object({ scope: z.string() }) },
  responses: { 204: { description: "Purged" } },
});
admin.openapi(purge, (c) => c.body(null, 204));
