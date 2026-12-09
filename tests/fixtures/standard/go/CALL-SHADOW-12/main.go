package main

func wrap(s string) string { return s }

func Apply[wrap ~string](x string) wrap { return wrap(x) }

func main() { _ = Apply[string]("a"); _ = wrap("b") }
