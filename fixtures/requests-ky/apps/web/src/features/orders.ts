import ky from "ky";

// An instance that is not exported: no record exists for its calls without a rule.
const local = ky.create({ prefixUrl: "/api" });

export const getOrder = (id: string) => local.get(`orders/${id}`);
