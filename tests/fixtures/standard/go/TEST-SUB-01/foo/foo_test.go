package foo

import "testing"

func TestAdd(t *testing.T) {
	t.Run("small", func(t *testing.T) { _ = Add(1, 2) })
	t.Run("big", func(t *testing.T) { _ = Add(100, 200) })
}
