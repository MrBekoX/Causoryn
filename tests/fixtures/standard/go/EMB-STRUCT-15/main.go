package main

import "io"

type Timestamps struct{ Created int64 }
type Audit struct{ By string }

type Doc struct {
	Timestamps
	*Audit
	io.Reader
	Title string
}

func main() { _ = Doc{} }
