package p

import "testing"

func Helper() int { return 2 }

func TestReal(t *testing.T) { _ = Real(); _ = Helper() }
