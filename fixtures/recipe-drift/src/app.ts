import { Hono } from "hono";
import { listUsers, showUser, saveUser, removeUser } from "./handlers";

export const app = new Hono();

app.get("/users", listUsers);
app.get("/users/:id", showUser);
app.post("/users", saveUser);
app.delete("/users/:id", removeUser);
