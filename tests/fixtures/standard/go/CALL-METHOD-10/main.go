package main

type Logger interface{ Log(string) }

type Service struct{ Logger }

type nop struct{}

func (nop) Log(string) {}

func main() {
	s := Service{Logger: nop{}}
	s.Log("x")
}
