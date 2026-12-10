package foo

import "testing"

type suite struct{}

func (s *suite) TestMethod(t *testing.T) {}

func TestRuns(t *testing.T) { (&suite{}).TestMethod(t) }
