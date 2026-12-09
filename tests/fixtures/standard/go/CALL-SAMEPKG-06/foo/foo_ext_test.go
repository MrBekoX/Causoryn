package foo_test

import (
	"testing"

	"example.com/row/foo"
)

func TestAddExt(t *testing.T) {
	if foo.Add(1, 2) != 3 {
		t.Fatal("bad")
	}
}
