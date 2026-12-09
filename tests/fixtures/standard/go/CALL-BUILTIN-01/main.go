package main

func main() {
	s := make([]int, 0, 4)
	s = append(s, len(s))
	_ = new(int)
	_ = cap(s)
	println(min(1, 2))
}
