package main

func process(n int) int { return n }

func apply(process func(int) int, n int) int {
	return process(n)
}

func main() {
	_ = apply(func(n int) int { return n + 1 }, 1)
	_ = process(2)
}
