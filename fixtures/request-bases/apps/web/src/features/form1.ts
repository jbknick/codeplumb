import { ABSOLUTE, API_BASE, V1 } from "../lib/constants";
import { LEGACY_BASE } from "../lib";

const LOCAL = "/api";
let MUTABLE = "/api";
var DOUBLE = "/api";
var DOUBLE = "/v1";
MUTABLE = "/v1";
const TWICE = "/api";
const TWICE_AGAIN = "/v1";

export const localTemplate = () => fetch(`${LOCAL}/users`);
export const localConcat = () => fetch(LOCAL + "/users");
export const localParam = (id: string) => fetch(`${LOCAL}/users/${id}`);
export const importedTemplate = () => fetch(`${V1}/users`);
export const importedConcat = () => fetch(API_BASE + "/users");
export const importedPost = () => fetch(`${V1}/users`, { method: "POST" });
export const barrelAlias = () => fetch(`${LEGACY_BASE}/reports`);
export const absolute = () => fetch(`${ABSOLUTE}/users`);
export const reassigned = () => fetch(`${MUTABLE}/users`);
export const shadowed = (API_BASE: string) => fetch(`${API_BASE}/users`);
export const shadowedInner = (items: string[]) => items.map((V1) => fetch(`${V1}/users`));
export const boundTwiceVar = () => fetch(`${DOUBLE}/users`);
export function boundTwice() {
  const TWICE = "/v1";
  return fetch(`${TWICE}/users`);
}
export const outerTwice = () => fetch(`${TWICE}/users`);
export const unusedTwice = TWICE_AGAIN;
