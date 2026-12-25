package main

import (
	"fmt"
	"net/http"
	"os"
)

// usersPath is a package constant the index reads.
const usersPath = "/api/users"

// Cache has a Get method that is not an HTTP request.
type Cache struct{}

func (c *Cache) Get(key string) string { return key }

// Client calls the users service; its base URL comes from the environment.
type Client struct {
	http  *http.Client
	base  string
	cache *Cache
}

func (c *Client) List() {
	c.http.Get(c.base + "/api/users")
}

func (c *Client) Show(id int) {
	c.http.Get(fmt.Sprintf("%s/api/users/%d", c.base, id))
}

func (c *Client) Create() {
	c.http.Post(os.Getenv("USERS_API")+usersPath, "application/json", nil)
}

func (c *Client) Missing() {
	c.http.Get(c.base + "/api/missing")
}

func (c *Client) Billing() {
	c.http.Get("https://billing.example.com/api/users")
}

func (c *Client) Cached() string {
	return c.cache.Get("/api/users")
}

func remove(id string) {
	req, _ := http.NewRequest(http.MethodDelete, os.Getenv("USERS_API")+"/api/users/"+id, nil)
	http.DefaultClient.Do(req)
}
