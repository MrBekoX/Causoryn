package analyze

import (
	"reflect"
	"testing"
)

func TestFileGateTerms(t *testing.T) {
	cases := []struct {
		name    string
		path    string
		content string
		goMinor int
		want    []string
	}{
		{"ungated", "a.go", "package a\n", 0, nil},
		{"os suffix", "a_linux.go", "package a\n", 0, []string{"linux"}},
		{"os arch suffix", "a_linux_amd64.go", "package a\n", 0, []string{"amd64", "linux"}},
		{"test suffix is no term", "a_test.go", "package a\n", 0, nil},
		{"suffix and test", "a_windows_test.go", "package a\n", 0, []string{"windows"}},
		{"unix is a tag, not a suffix", "a_unix.go", "package a\n", 0, nil},
		{"conjunction is split", "a.go", "//go:build linux && amd64\n\npackage a\n", 0, []string{"amd64", "linux"}},
		{"disjunction is one term", "a.go", "//go:build linux || darwin\n\npackage a\n", 0, nil},
		{"suffix equals tag", "a_linux.go", "//go:build linux\n\npackage a\n", 0, []string{"linux"}},
		{"legacy lines", "a.go", "// +build linux\n// +build amd64\n\npackage a\n", 0, []string{"amd64", "linux"}},
		{"legacy comma", "a.go", "// +build linux,amd64\n\npackage a\n", 0, []string{"amd64", "linux"}},
		{"go:build wins over +build", "a.go", "//go:build linux\n// +build windows\n\npackage a\n", 0, []string{"linux"}},
		{"plus build without blank line is a comment", "a.go", "// +build linux\npackage a\n", 0, nil},
		{"after the package clause", "a.go", "package a\n\n//go:build linux\n", 0, nil},
		{"release tag below 1.21 is kept", "a.go", "//go:build go1.18\n\npackage a\n", 20, []string{"go1.18"}},
		{"release tag within the go line is true", "a.go", "//go:build go1.21\n\npackage a\n", 22, nil},
		{"release tag above the go line is kept", "a.go", "//go:build go1.24\n\npackage a\n", 22, []string{"go1.24"}},
		{"negated release tag is kept", "a.go", "//go:build !go1.21\n\npackage a\n", 22, []string{"!go1.21"}},
		{"release tag inside a conjunction", "a.go", "//go:build go1.21 && linux\n\npackage a\n", 22, []string{"linux"}},
	}
	cases[7].want = []string{"linux || darwin"}
	for _, c := range cases {
		got := fileGate(c.path, c.content, false, c.goMinor).terms
		if len(got) == 0 && len(c.want) == 0 {
			continue
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: terms %q, want %q", c.name, got, c.want)
		}
	}
	if got := fileGate("a.go", "package a\n", true, 0).terms; !reflect.DeepEqual(got, []string{"cgo"}) {
		t.Errorf("import \"C\": terms %q, want [cgo]", got)
	}
}

func TestGateCoversAndExcludes(t *testing.T) {
	mk := func(path, content string) *fileCtx {
		return &fileCtx{relativePath: path, gate: fileGate(path, content, false, 0)}
	}
	ungated := mk("u.go", "package a\n")
	linux := mk("a_linux.go", "package a\n")
	linuxAmd := mk("a_linux_amd64.go", "package a\n")
	windows := mk("a_windows.go", "package a\n")
	android := mk("a_android.go", "package a\n")
	arm := mk("a_arm64.go", "package a\n")
	amd := mk("a_amd64.go", "package a\n")
	if !gateCovers(ungated, ungated) || !gateCovers(linux, ungated) || !gateCovers(linuxAmd, linux) || !gateCovers(linux, linux) {
		t.Error("an ungated declaration, or one with the same or fewer terms, is covered")
	}
	if gateCovers(ungated, linux) || gateCovers(linux, linuxAmd) || gateCovers(linux, windows) {
		t.Error("a declaration with a term the file lacks is not covered")
	}
	if !gateExcludes(linux, windows) || !gateExcludes(arm, amd) || !gateExcludes(linuxAmd, windows) {
		t.Error("different GOOS (or GOARCH) suffixes are exclusive")
	}
	if gateExcludes(linux, android) || gateExcludes(android, linux) {
		t.Error("linux and android names build together on android")
	}
	if gateExcludes(linux, ungated) || gateExcludes(linux, amd) || gateExcludes(linux, linux) {
		t.Error("no suffix, a suffix of another dimension, or the same suffix is not exclusive")
	}
}
