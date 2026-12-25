function fetch(path: string) {
  return path;
}

export const local = () => fetch("/api/users");
