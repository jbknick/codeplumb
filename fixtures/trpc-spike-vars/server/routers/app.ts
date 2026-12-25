import { publicProcedure, router } from "../trpc";
import { postsRouter } from "./posts";
import { usersRouter } from "./users";

export const appRouter = router({
  posts: postsRouter,
  users: usersRouter,
  health: publicProcedure.query(() => "ok"),
});

export type AppRouter = typeof appRouter;
