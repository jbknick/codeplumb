import axios from "axios";
import defaultApi from "../lib/http";
import { api, constApi, envApi, kyApi, legacyApi, makeApi, makeConstApi, opaqueApi } from "../lib";
import { api as direct } from "../lib/http";

export const viaFactory = makeApi();
export const viaConstFactory = makeConstApi();

export const named = () => api.get("/users");
export const namedPost = () => api.post("/users", {});
export const direct1 = () => direct.get("/users/1");
export const legacy = () => legacyApi.get("/users");
export const legacyReports = () => legacyApi.get("/reports");
export const byDefault = () => defaultApi.get("/users");
export const ky1 = () => kyApi.get("users");
export const constBase = () => constApi.get("/users");
export const envBase = () => envApi.get("/users");
export const opaque = () => opaqueApi.get("/users");
export const factory = () => viaFactory.get("/users");
export const factoryConst = () => viaConstFactory.get("/users");
export const inlineFactory = () => makeApi().get("/users");
export const shadowedInstance = (api: { get(u: string): unknown }) => api.get("/users");
export const bareAxios = () => axios.get("/users");
