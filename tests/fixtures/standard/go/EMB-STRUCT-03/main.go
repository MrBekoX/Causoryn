package main

type Base[T any] struct{ Value T }

type Counter struct {
	Base[int]
}

type Pair[K comparable, V any] struct{ K K; V V }

type Named struct {
	Pair[string, int]
}

func main() { _ = Counter{}; _ = Named{} }
