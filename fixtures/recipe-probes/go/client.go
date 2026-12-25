package main

import "fmt"

func requests() {
	c.Do(base + "/users")
	c.Do(fmt.Sprintf("%s/orders/%d", base, 1))
	c.Do("/plain")
	c.Get("https://example.test/health")
	c.Get(key)
	c.Do(fmt.Sprintf("no-slash/%s", key))
	c.Do("a" + "/b")
}
