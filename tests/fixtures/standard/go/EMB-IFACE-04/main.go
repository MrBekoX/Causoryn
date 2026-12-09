package main

type MyInt int

type OnlyMyInt interface {
	MyInt
}

func Sum[T OnlyMyInt](xs ...T) (s T) {
	for _, x := range xs {
		s += x
	}
	return
}

func main() { _ = Sum(MyInt(1)) }
