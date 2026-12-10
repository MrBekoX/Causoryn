package analyze

import "testing"

func TestHasOSArchSuffix(t *testing.T) {
	cases := map[string]bool{
		"a.go":                   false,
		"a_linux.go":             true,
		"a_linux_amd64.go":       true,
		"a_amd64.go":             true,
		"a_linux_test.go":        true,
		"a_test.go":              false,
		"linux.go":               false, // no `_`: the name is not a suffix
		"x/a_windows.go":         true,
		"a_unix.go":              false, // `unix` is a build tag, not a GOOS
		"a_notanos_amd64_x.go":   false,
		"a_darwin_arm64_test.go": true,
	}
	for name, want := range cases {
		if got := hasOSArchSuffix(name); got != want {
			t.Errorf("hasOSArchSuffix(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestHasBuildLine(t *testing.T) {
	cases := map[string]bool{
		"//go:build ignore\n\npackage main\n":             true,
		"// Copyright\n\n//go:build linux\n\npackage a\n": true,
		"/* c */ //go:build linux\npackage a\n":           true,
		"// +build tools\n\npackage a\n":                  true,
		"package a\n\n//go:build linux\n":                 false, // after the package clause
		"// go:build linux\npackage a\n":                  false, // not a directive
		"//go:builder x\npackage a\n":                     false,
		"/*\n//go:build linux\n*/\npackage a\n":           false, // inside a block comment
		"package a\n":                                     false,
	}
	for content, want := range cases {
		if got := hasBuildLine(content); got != want {
			t.Errorf("hasBuildLine(%q) = %v, want %v", content, got, want)
		}
	}
}

func TestSkippedByPackagePattern(t *testing.T) {
	cases := map[string]bool{
		"a_test.go":                false,
		"pkg/a_test.go":            false,
		"testdata/a_test.go":       true,
		"pkg/testdata/x/a_test.go": true,
		"_x/a_test.go":             true,
		"pkg/.hidden/a_test.go":    true,
		"vendor/m/a_test.go":       true,
		"pkg/testdatax/a_test.go":  false,
	}
	for name, want := range cases {
		if got := skippedByPackagePattern(name, nil); got != want {
			t.Errorf("skippedByPackagePattern(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestVersionlessName(t *testing.T) {
	cases := map[string]string{
		"github.com/labstack/echo/v4": "echo",
		"github.com/go-chi/chi/v5":    "chi",
		"example.com/m/v10":           "m",
		"example.com/m/v":             "",
		"example.com/m/vx":            "",
		"net/http":                    "",
		"v2":                          "",
	}
	for in, want := range cases {
		if got := versionlessName(in); got != want {
			t.Errorf("versionlessName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestParseGoModReplaces(t *testing.T) {
	text := "module example.com/m\n\ngo 1.26\n\nreplace a.example/x => ./x\n\nreplace (\n\tb.example/y v1.0.0 => ../y\n\tc.example/z => d.example/z v1.2.3 // pinned\n)\n"
	got := parseGoModReplaces(text)
	if len(got) != 3 {
		t.Fatalf("parseGoModReplaces: %d directives, want 3: %+v", len(got), got)
	}
}
