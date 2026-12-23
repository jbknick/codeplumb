(ns app.routes
  (:require [compojure.core :refer [defroutes context GET POST]]
            [app.users :as users]
            [app.orders :as orders]))

(defroutes user-routes
  (GET "/:id" [id] (users/get-user id))
  (POST "/" req users/create-user))

(defroutes app-routes
  (context "/users" [] user-routes)
  (context "/orders" [] orders/order-routes)
  (context "/admin" []
    (GET "/stats" [] (users/stats)))
  '(GET "/quoted" [] users/stats))
