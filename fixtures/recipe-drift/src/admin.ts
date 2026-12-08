import { Hono } from "hono";

const guard = async (_c: unknown, next: () => Promise<void>) => {
  await next();
};

export const admin = new Hono();

admin.use("/admin/*", guard);
admin.use("/admin/audit/*", guard);
