import ky from "ky";

export const api = ky.create({ prefixUrl: "/api" });
export const slashed = ky.create({ prefixUrl: "/api/" });
export const bare = ky.create({ timeout: 5000 });
export const envApi = ky.create({ prefixUrl: process.env.API_URL });
export const extended = api.extend({ headers: { a: "1" } });
