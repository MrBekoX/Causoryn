package main

import "example.com/row/config"

func check(config *config.Config) error {
	return config.Validate()
}

func main() {
	_ = check(&config.Config{})
	_ = config.Validate(&config.Config{})
}
