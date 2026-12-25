import axios from "axios";

// An instance that is not exported: no record exists for its calls without a rule.
const local = axios.create({ baseURL: "/api" });

export const getOrder = (id: string) => local.get(`/orders/${id}`);
export const hostile = (axios: { get(u: string): unknown }) => axios.get("/api/users");

class Orders {
  private http = axios.create({ baseURL: "/api" });
  list() {
    return this.http.get("/orders/1");
  }
}
export const orders = new Orders();
