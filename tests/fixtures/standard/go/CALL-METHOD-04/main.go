package main

import "bytes"

type Report struct{}

func (r Report) String() string { return "report" }

func main() {
	var buf bytes.Buffer
	_ = buf.String()
}
