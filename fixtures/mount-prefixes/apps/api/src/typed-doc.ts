import { OpenAPIHono } from "@hono/zod-openapi";

export const typedDoc = new OpenAPIHono<{ Variables: { user: string } }>();

typedDoc.get("/docs", (c) => c.text("docs"));
