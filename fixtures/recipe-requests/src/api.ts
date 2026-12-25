// Five calls through an environment base. Without a rule each is recorded as `GET <dynamic>`.
const base = process.env.API_URL;

export const users = () => fetch(`${base}/api/users`);
export const user = (id: string) => fetch(`${base}/api/users/${id}`);
export const posts = () => fetch(`${base}/api/posts`);
export const tags = () => fetch(`${base}/api/tags`);
export const health = () => fetch(`${base}/api/health`);
