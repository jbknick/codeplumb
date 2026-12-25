import axios from "axios";

export const api = axios.create({ baseURL: "/api" });
export const bare = axios.create({ timeout: 5000 });
export const envApi = axios.create({ baseURL: process.env.API_URL });
export const nested = axios.create({ headers: { a: "1" }, baseURL: "/api" });
