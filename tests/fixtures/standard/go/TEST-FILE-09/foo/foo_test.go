//go:build !integration

package foo

import "testing"


func TestDefault(t *testing.T) { t.Log(1) }
