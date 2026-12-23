(ns app.users
  (:require [next.jdbc :as jdbc]))

(defn get-user [id]
  (jdbc/execute! db ["SELECT * FROM users WHERE id = ?" id]))

(defn create-user [table]
  ;; "SELECT * FROM in_a_comment"
  (jdbc/execute! db [(str "INSERT INTO " table " VALUES (?)")]))

(defn stats [] nil)
