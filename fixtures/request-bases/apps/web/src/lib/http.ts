import axios from "axios";
import ky from "ky";
import { API_BASE, V1 } from "./constants";

declare function getBase(): string;

export const api = axios.create({ baseURL: "/api" });
export const legacyApi = axios.create({ baseURL: "/v1" });
export const kyApi = ky.create({ prefixUrl: "/api" });
export const constApi = axios.create({ baseURL: API_BASE });
export const envApi = axios.create({ baseURL: `${process.env.API_URL}/v1` });
export const opaqueApi = axios.create({ baseURL: getBase() });
export function makeApi() {
  return axios.create({ baseURL: "/api" });
}
export function makeConstApi() {
  return axios.create({ baseURL: V1 });
}
export default axios.create({ baseURL: "/v1" });
