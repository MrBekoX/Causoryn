package main

func handler() {}

func main() {
	for _, handler := range []func(){func() {}} {
		handler()
	}
}
