package main

import "io"

type ReadCloser interface {
	io.Reader
	Close() error
}

func main() {}
