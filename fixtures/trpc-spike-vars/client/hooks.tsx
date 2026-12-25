import { createTRPCReact } from "@trpc/react-query";
import type { AppRouter } from "../server/routers/app";

export const api = createTRPCReact<AppRouter>();

export function Panel({ id }: { id: string }) {
  const posts = api.posts.list.useQuery({ limit: 10 });
  const user = api.users.byId.useQuery(id);
  const health = api.health.useQuery();
  const create = api.posts.create.useMutation();
  const rename = api.users.rename.useMutation();
  return [posts, user, health, create, rename];
}
