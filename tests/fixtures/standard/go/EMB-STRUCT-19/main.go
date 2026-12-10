package main

import "example.com/row/osx"

type File struct {
	osx.Handle
}

func main() { _ = File{} }
