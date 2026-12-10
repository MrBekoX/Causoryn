package config

type Config struct{ Name string }

func Validate(c *Config) error { return nil }

func (c *Config) Validate() error { return nil }
