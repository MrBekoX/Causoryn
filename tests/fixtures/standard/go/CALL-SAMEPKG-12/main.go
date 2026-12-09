package main

func Zero[T any]() T {
	var z T
	return z
}

func Pair[K comparable, V any](k K, v V) map[K]V { return map[K]V{k: v} }

func main() {
	_ = Zero[int]()
	_ = Pair[string, int]("a", 1)
}
