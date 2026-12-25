import { API_BASE } from "../lib/constants";

declare const config: { api: { url: string } };
declare const A: string;
declare const B: string;
const OBJ = { url: "/api" };

export const viaUrl = () => fetch(new URL("/users", "https://api.example.com/api"));
export const viaUrlConst = () => fetch(new URL("/users", API_BASE).toString());
export const twoParts = () => fetch(A + B + "/users");
export const fromConfig = () => fetch(`${config.api.url}/users`);
export const fromObject = () => fetch(`${OBJ.url}/users`);
