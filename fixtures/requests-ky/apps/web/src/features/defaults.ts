import ky from "ky";

export const all = () =>
  Promise.all([
    ky.get("/api/users"),
    ky.delete("/api/users/1"),
    ky.head("/api/users"),
    ky.options("/api/users"),
    ky.post("/api/users", { json: {} }),
    ky.put("/api/users/1", { json: {} }),
    ky.patch("/api/users/1", { json: {} }),
  ]);
