(ns app.orders
  (:require [compojure.core :refer [defroutes GET]]))

(defn list-orders [req] [])

(defroutes order-routes
  (GET "/" req list-orders))
