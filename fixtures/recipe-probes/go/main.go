package main

import (
	"net/http"

	"example.test/datalib"
)

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", health)
	mux.Handle("/files", files)
	m := map[string]int{}
	_ = m
	cfg.Get("/x")
	datalib.FindAll("users")
	local.Find("x")
	_ = "SELECT id FROM accounts"
	_ = "just text"
}
