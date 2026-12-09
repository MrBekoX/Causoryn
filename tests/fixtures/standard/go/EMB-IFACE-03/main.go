package main

type Integer interface {
	~int | ~int64
}

type Float interface {
	~float32 | ~float64
}

type Number interface {
	Integer | Float
}

type Ordered interface {
	Integer
	~string
}

func main() {}
