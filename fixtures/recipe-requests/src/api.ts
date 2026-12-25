// Five calls through an environment base, on a client no built-in rule knows. Without a rule none is recorded.
const base = process.env.API_URL;
declare const http: { get(url: string): Promise<unknown> };
export const users = () => http.get(`${base}/api/users`);
export const user = (id: string) => http.get(`${base}/api/users/${id}`);
export const posts = () => http.get(`${base}/api/posts`);
export const tags = () => http.get(`${base}/api/tags`);
export const health = () => http.get(`${base}/api/health`);
