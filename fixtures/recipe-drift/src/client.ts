export async function api(path: string, method = "GET"): Promise<Response> {
  return fetch(`/api${path}`, { method });
}
