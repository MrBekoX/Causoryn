package main

import x "example.com/row/a"

func one() string { return x.Name() }

func main() { _ = one(); _ = two() }
