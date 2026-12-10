package main

type Base struct{}

func (b *Base) Start() {}

type Server struct {
	Base
}

func main() {
	s := &Server{}
	s.Start()
}
