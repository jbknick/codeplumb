// access-call: positives on lines 8, 9, 10 and 11; negatives on lines 12 and 13.
import { db } from "data-lib";
import { client } from "./client.js";
import { helper } from "./util.js";

const list: number[] = [];

db.findMany({ where: 1 });
db.users.create({ name: "a" });
client.query("x");
client.remove("x");
helper.get("a");
list.find((n) => n > 1);
