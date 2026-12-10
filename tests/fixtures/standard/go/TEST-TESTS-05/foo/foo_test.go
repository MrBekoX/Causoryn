package foo

import "testing"

func TestInc(t *testing.T) {
	c := newCounter()
	c.Inc()
}
