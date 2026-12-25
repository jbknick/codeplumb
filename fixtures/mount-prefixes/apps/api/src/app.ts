import { Hono } from "hono";
import { audit } from "./audit";
import { createOrders } from "./orders";
import { createInvoices, createPicked } from "./picked";
import { reportsApi } from "./reports";
import { typed } from "./typed";
import { typedDoc } from "./typed-doc";
import { usersApi } from "./users";

const app = new Hono();

// Layout 1: type arguments on the constructor.
app.route("/typed", typed);
app.route("/typed-doc", typedDoc);
// Layout 2: a router exported under another name.
app.route("/users", usersApi);
app.route("/reports", reportsApi);
// Layout 3: a router a function in the repository returns.
app.route("/orders", createOrders());
// Not resolvable: each endpoint keeps the path it has on its own.
app.route("/audit", audit);
app.route("/picked", createPicked(true));
app.route("/invoices", createInvoices(new Hono()));

export default app;
