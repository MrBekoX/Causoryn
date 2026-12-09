package main

type Options struct{ Validate func(string) error }

func validate(s string) error { return nil }

func check(opts Options, s string) error {
	if validate := opts.Validate; validate != nil {
		return validate(s)
	}
	return validate(s)
}

func main() { _ = check(Options{}, "x") }
