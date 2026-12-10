//go:build !linux

package main

func platformName() string { return "other" }
