import { api } from "./client";

export const loadUsers = () => api("/users");
export const loadUser = (id: string) => api(`/users/${id}`);
