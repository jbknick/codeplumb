import axios from "axios";

// The default axios import: a relative path would need `axios.defaults.baseURL`, so only absolute URLs are read.
const url = "https://api.example.com/users";

export const all = () =>
  Promise.all([
    axios.get(url),
    axios.get("https://api.example.com/users"),
    axios.delete("https://api.example.com/users/1"),
    axios.head("https://api.example.com/users"),
    axios.options("https://api.example.com/users"),
    axios.post("https://api.example.com/users", {}),
    axios.put("https://api.example.com/users/1", {}),
    axios.patch("https://api.example.com/users/1", {}),
    axios.get("/users"),
  ]);
