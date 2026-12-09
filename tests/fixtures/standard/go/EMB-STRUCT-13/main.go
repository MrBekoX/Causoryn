package main

import "example.com/row/model"

type IntBox struct {
	model.Base[int]
}

func main() { _ = IntBox{} }
