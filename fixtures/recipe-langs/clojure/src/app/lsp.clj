(ns app.lsp
  (:require [jsonrpc.server :as server]
            [other.server :as other]))

(defmethod server/receive-request "textDocument/hover" [_ ctx params]
  nil)

(defmethod server/receive-notification "initialized" [_ ctx params]
  nil)

(defmethod other/receive-request "not/ours" [_] nil)

(defmethod print-method :default [x w] nil)
