import { Hono } from "hono";

const day = new Hono<{ Variables: { user: string } }>();
day.get("/day", (c) => c.text("day"));

const night = new Hono();
night.get("/night", (c) => c.text("night"));

// Either router, chosen at run time: the mount cannot say which one it is.
export const audit = process.env.NIGHT ? night : day;
