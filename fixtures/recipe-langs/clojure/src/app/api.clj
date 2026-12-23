(ns app.api
  (:require [next.jdbc :as jdbc]))

(defn list-items [req]
  (jdbc/execute! db ["SELECT * FROM items"]))

(defn create-item [req]
  (jdbc/execute! db ["INSERT INTO items (id) VALUES (?)" 1]))

(defn show-item [req] nil)

(def routes
  ["/api"
   ["/items" {:get list-items :post create-item}]
   ["/items/:id" {:get show-item}]])
