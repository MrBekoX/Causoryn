package main

func retry() {}

func run(retry func()) {
	retry()
}

func main() { run(retry) }
