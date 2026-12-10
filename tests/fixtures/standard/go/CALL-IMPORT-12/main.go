package main

import "example.com/row/clients/http"

type fake struct{}

func (fake) Get(u string) string { return "" }

var http2 = fake{}

func main() { _ = httpclient.Get("x") }
