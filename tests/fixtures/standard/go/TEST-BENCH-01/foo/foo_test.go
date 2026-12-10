package foo

import "testing"

func BenchmarkAdd(b *testing.B) {
	for i := 0; i < b.N; i++ {
		Add(1, 2)
	}
}

func TestAdd(t *testing.T) { _ = Add(1, 2) }
