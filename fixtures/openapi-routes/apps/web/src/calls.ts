export const listUsers = () => fetch("/users");
export const getUser = (id: string) => fetch(`/users/${id}`);
export const createUser = (body: string) => fetch("/users", { method: "POST", body });
export const listOrders = () => fetch("/orders");
export const getOrder = (id: string) => fetch(`/orders/${id}`);
export const adminStats = () => fetch("/admin/stats");
export const purge = (scope: string) => fetch(`/admin/purge/${scope}`, { method: "POST" });
export const health = () => fetch("/health");
export const removeInternal = () => fetch("/internal/unused", { method: "DELETE" });
