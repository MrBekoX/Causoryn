package foo

import "testing"

func TestAdd(t *testing.T) {
	if Add(1, 2) != helper()+2 {
		t.Fatal("bad")
	}
}
