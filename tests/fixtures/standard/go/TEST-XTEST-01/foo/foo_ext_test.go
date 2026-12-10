package foo_test

import (
	"testing"

	"example.com/row/foo"
)

func TestExternal(t *testing.T) { _ = foo.Add(1, 2) }
