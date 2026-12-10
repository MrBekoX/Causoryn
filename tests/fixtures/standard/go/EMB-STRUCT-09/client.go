package main

type Client struct {
	conn
	name string
}

func main() { _ = Client{} }
