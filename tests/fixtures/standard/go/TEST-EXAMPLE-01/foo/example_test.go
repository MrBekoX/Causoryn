package foo_test

import (
	"fmt"

	"example.com/row/foo"
)

func ExampleAdd() {
	fmt.Println(foo.Add(1, 2))
	// Output: 3
}
