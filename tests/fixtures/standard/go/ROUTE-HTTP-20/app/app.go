package app

import "net/http"

type Client struct{}

func (c *Client) Get(path string, out any) error    { return nil }
func (c *Client) Post(path string, body any) error  { return nil }
func (c *Client) Delete(path string, opts any) error { return nil }

func Handler() http.Handler {
	c := &Client{}
	var users []string
	_ = c.Get("/v1/users", &users)
	_ = c.Post("/v1/orders", users)
	_ = c.Delete("/v1/orders/1", nil)
	return http.NewServeMux()
}
