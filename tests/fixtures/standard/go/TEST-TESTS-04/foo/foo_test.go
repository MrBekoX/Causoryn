package foo

import "testing"

func TestAdd(t *testing.T) {
	t.Run("sub", func(t *testing.T) { _ = Add(1, 2) })
}
