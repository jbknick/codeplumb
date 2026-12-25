import { z } from "zod";
import { publicProcedure, router } from "../trpc";

export const usersMethods = {
  byId: publicProcedure.input(z.string()).query(({ input }) => ({ id: input })),
  rename: publicProcedure.input(z.object({ id: z.string(), name: z.string() })).mutation(({ input }) => input),
};
export const usersRouter = router(usersMethods);
