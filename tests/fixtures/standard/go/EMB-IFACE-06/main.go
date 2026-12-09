package main

type Logger interface{ Log(string) }

type Service struct {
	Logger
}

func main() { _ = Service{} }
