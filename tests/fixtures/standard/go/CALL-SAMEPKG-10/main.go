package main

func compute() int { return 1 }

func main() {
	f := func() int { return compute() }
	_ = f()
	go func() { compute() }()
}
