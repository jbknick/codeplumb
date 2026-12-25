import { z } from "zod";
import { publicProcedure, router } from "../trpc";

export const postsRouter = router({
  list: publicProcedure.input(z.object({ limit: z.number() })).query(({ input }) => [input.limit]),
  create: publicProcedure.input(z.object({ title: z.string() })).mutation(({ input }) => ({ id: 1, ...input })),
});
