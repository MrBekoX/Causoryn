package main

type T struct{}

func (T) M() {}

func main() {
	var t T
	f := t.M
	f()
	T.M(t)
	(*T).M(&t)
}
