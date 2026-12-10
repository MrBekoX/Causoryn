package main

type Client struct{}

func (c *Client) Get(path string, out any) error   { return nil }
func (c *Client) Post(path string, body any) error { return nil }

func main() {
	c := &Client{}
	var users []string
	_ = c.Get("/v1/users", &users)
	_ = c.Post("/v1/orders", users)
}
