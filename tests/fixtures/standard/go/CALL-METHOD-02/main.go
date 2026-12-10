package main

type A struct{}
type B struct{}

func (A) Run() {}
func (B) Run() {}

func main() {
	A{}.Run()
	var b B
	b.Run()
}
