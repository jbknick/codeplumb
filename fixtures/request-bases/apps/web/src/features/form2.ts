import { FROM_ENV } from "../lib/constants";

const WITH_FALLBACK = process.env.API_URL ?? "http://localhost:3000";
const WITH_OR = process.env.API_URL || "/api";
const NON_NULL = process.env.API_URL!;
const CAST = process.env.API_URL as string;
const VITE = import.meta.env.VITE_API_URL;
const WITH_PATH = `${process.env.API_URL}/v1`;
const FALLBACK_PATH = process.env.API_URL ?? "http://localhost:3000/v1";

export const fallback = () => fetch(`${WITH_FALLBACK}/api/users`);
export const orFallback = () => fetch(`${WITH_OR}/users`);
export const nonNull = () => fetch(`${NON_NULL}/api/users`);
export const cast = () => fetch(`${CAST}/v1/users`);
export const vite = () => fetch(`${VITE}/v1/users`);
export const inlineEnv = () => fetch(`${process.env.API_URL}/api/users`);
export const inlineVite = () => fetch(`${import.meta.env.VITE_API_URL}/v1/reports`);
export const envWithPath = () => fetch(`${WITH_PATH}/users`);
export const envWithPathConcat = () => fetch(WITH_PATH + "/users");
export const fallbackWithPath = () => fetch(`${FALLBACK_PATH}/users`);
export const importedEnv = () => fetch(`${FROM_ENV}/api/orders`);
