package main

func pick() func() string { return func() string { return "x" } }

func render() string { return "page" }

func main() {
	render := pick()
	_ = render()
}
