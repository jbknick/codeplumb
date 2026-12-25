declare function getBase(): string;
declare const config: { api: { url: string } };
let counter = "/api";
counter += "/x";

export const called = () => fetch(`${getBase()}/users`);
export const param = (base: string) => fetch(`${base}/users`);
export const grown = () => fetch(`${counter}/users`);
export const calledPost = () => fetch(`${getBase()}/users`, { method: "POST" });
export const noEndpoint = () => fetch(`${getBase()}/nothing`);
export const pathUnread = (p: string) => fetch(`${getBase()}${p}`);
export const unknownMethod = (m: string) => fetch(`${getBase()}/users`, { method: m });
export const calledReports = () => fetch(`${getBase()}/reports`);
export const calledOrders = () => fetch(`${getBase()}/orders`);
