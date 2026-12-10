package main

import "example.com/row/util"

type tool struct{}

func (tool) Do() string { return "tool" }

var util2 = tool{}

func main() { _ = helpers.Do() }
