// Calls whose URL is written out: the rules and the built-in reader have always read these the same way.
export const literalGet = () => fetch("/api/users");
export const literalPost = () => fetch("/v1/users", { method: "POST" });
export const literalMissing = () => fetch("/api/nothing");
