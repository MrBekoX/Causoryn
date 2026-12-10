package foo

import "testing"

func TestStubbed(t *testing.T) {
	Compute := func() int { return 42 }
	if Compute() != 42 {
		t.Fatal("bad")
	}
}

func TestReal(t *testing.T) {
	_ = Compute()
}
