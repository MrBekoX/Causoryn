package main

func ok() bool { return true }

func next() int { return 0 }

func main() {
	if v := next(); v > 0 && ok() {
		_ = v
	}
	for i := next(); i < next(); i += next() {
	}
	switch next() {
	case next():
	}
}
