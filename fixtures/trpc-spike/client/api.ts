import { createTRPCClient, httpBatchLink } from "@trpc/client";
import type { AppRouter } from "../server/routers/app";

export const trpc = createTRPCClient<AppRouter>({
  links: [httpBatchLink({ url: "/api/trpc" })],
});

export async function run() {
  const list = await trpc.posts.list.query({ limit: 10 });
  const made = await trpc.posts.create.mutate({ title: "hi" });
  const user = await trpc.users.byId.query("u1");
  const renamed = await trpc.users.rename.mutate({ id: "u1", name: "Ann" });
  const ok = await trpc.health.query();
  return [list, made, user, renamed, ok];
}
