package main

func helper() int { return 1 }

func main() {
	helper := func() int { return 2 }
	_ = helper()
}
