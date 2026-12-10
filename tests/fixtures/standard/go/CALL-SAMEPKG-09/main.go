package main

func fact(n int) int {
	if n < 2 {
		return 1
	}
	return n * fact(n-1)
}

func cleanup() {}

func worker() {}

func main() {
	defer cleanup()
	go worker()
	_ = fact(3)
}
