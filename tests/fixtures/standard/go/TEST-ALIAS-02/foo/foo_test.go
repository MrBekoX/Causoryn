package foo

import "testing"

type T = testing.T

func TestA(t *T) { t.Log(1) }
