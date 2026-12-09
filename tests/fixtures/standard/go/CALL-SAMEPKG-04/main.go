package main

import "example.com/row/util"

func local() int { return util.Double(2) }

func main() { _ = local() }
