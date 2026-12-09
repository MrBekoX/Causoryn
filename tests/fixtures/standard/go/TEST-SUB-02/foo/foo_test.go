package foo

import "testing"

func TestAddTable(t *testing.T) {
	cases := []struct {
		name string
		a, b int
		want int
	}{{"one", 1, 2, 3}, {"two", 2, 2, 4}}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := Add(tc.a, tc.b); got != tc.want {
				t.Fatalf("got %d", got)
			}
		})
	}
}
