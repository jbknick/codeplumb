package main

import "net/http"

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/users", list)
	mux.HandleFunc("GET /api/users/{id}", get)
	mux.HandleFunc("POST /api/users", create)
	mux.HandleFunc("DELETE /api/users/{id}", destroy)
	http.ListenAndServe(":8080", mux)
}

func list(w http.ResponseWriter, r *http.Request) {}

func get(w http.ResponseWriter, r *http.Request) {}

func create(w http.ResponseWriter, r *http.Request) {}

func destroy(w http.ResponseWriter, r *http.Request) {}
