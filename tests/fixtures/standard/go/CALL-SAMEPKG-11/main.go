package main

func Map[T, U any](xs []T, f func(T) U) []U {
	var out []U
	for _, x := range xs {
		out = append(out, f(x))
	}
	return out
}

func itoa(n int) string { return "" }

func main() {
	_ = Map([]int{1}, itoa)
}
