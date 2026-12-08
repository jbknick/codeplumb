export const listUsers = (c: { text(s: string): string }) => c.text("users");
export const showUser = (c: { text(s: string): string }) => c.text("user");
export const saveUser = (c: { text(s: string): string }) => c.text("saved");
export const removeUser = (c: { text(s: string): string }) => c.text("removed");
