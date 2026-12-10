package main

func next() int { return 1 }

func build() (next func() int) {
	next = func() int { return 7 }
	_ = next()
	return
}

func main() { _ = build() }
