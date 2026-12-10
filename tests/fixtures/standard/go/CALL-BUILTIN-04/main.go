package main

func size() int { return 3 }

func main() {
	len := size
	_ = len()
}
