package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	"causoryn/go-worker/internal/analyze"
)

func TestParseRequestModuleFiles(t *testing.T) {
	validReq := `{"id":"m1","type":"analyze","protocolVersion":"1","files":[{"path":"a/util/u.go","content":"package util\nfunc Help() {}\n"},{"path":"cmd/main.go","content":"package main\nimport \"example.com/demo/a/util\"\nfunc main() { util.Help() }\n"}],"moduleFiles":[{"relativePath":"go.mod","content":"module example.com/demo\n\ngo 1.22\n"}]}`
	out := processLine(validReq)
	var resp workerResponse
	if err := json.Unmarshal(out, &resp); err != nil {
		t.Fatalf("failed to unmarshal response: %v", err)
	}
	if resp.Status != "ready" {
		t.Fatalf("expected status ready, got %q (raw=%s)", resp.Status, string(out))
	}
	foundVerified := false
	for _, e := range resp.Edges {
		if e.Kind == "CALLS" && e.From.QualifiedName == "main.main" && e.To.QualifiedName == "util.Help" && e.Resolution == "verified" {
			foundVerified = true
			break
		}
	}
	if !foundVerified {
		t.Fatalf("expected verified CALLS edge with moduleFiles go.mod, got edges=%+v", resp.Edges)
	}

	// Reject unknown field in moduleFiles[]
	unknownFieldReq := `{"id":"m2","type":"analyze","files":[{"path":"main.go","content":"package main\n"}],"moduleFiles":[{"relativePath":"go.mod","content":"module x\n","extra":1}]}`
	var errResp errorResponse
	if err := json.Unmarshal(processLine(unknownFieldReq), &errResp); err != nil {
		t.Fatalf("failed to unmarshal error response: %v", err)
	}
	if errResp.Status != "error" || errResp.Error.Code != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT for unknown field in moduleFiles, got %+v", errResp)
	}

	// Reject path traversal in moduleFiles[]
	traversalReq := `{"id":"m3","type":"analyze","files":[{"path":"main.go","content":"package main\n"}],"moduleFiles":[{"relativePath":"../go.mod","content":"module x\n"}]}`
	errResp = errorResponse{}
	if err := json.Unmarshal(processLine(traversalReq), &errResp); err != nil {
		t.Fatalf("failed to unmarshal error response: %v", err)
	}
	if errResp.Status != "error" || errResp.Error.Code != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT for traversal in moduleFiles, got %+v", errResp)
	}

	// Reject duplicate relativePath in moduleFiles[]
	dupReq := `{"id":"m4","type":"analyze","files":[{"path":"main.go","content":"package main\n"}],"moduleFiles":[{"relativePath":"go.mod","content":"module x\n"},{"relativePath":"go.mod","content":"module y\n"}]}`
	errResp = errorResponse{}
	if err := json.Unmarshal(processLine(dupReq), &errResp); err != nil {
		t.Fatalf("failed to unmarshal error response: %v", err)
	}
	if errResp.Status != "error" || errResp.Error.Code != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT for duplicate moduleFiles, got %+v", errResp)
	}
}

// The file count limit messages use the same wording as the Roslyn, Python
// and Rust workers ("file count limit exceeded: N > M").
func TestFileCountLimitMessages(t *testing.T) {
	files := make([]string, 0, 5001)
	for i := 0; i < 5001; i++ {
		files = append(files, `{"path":"f`+strconv.Itoa(i)+`.go","content":"package f\n"}`)
	}
	var errResp errorResponse
	tooManyFiles := `{"id":"l1","type":"analyze","files":[` + strings.Join(files, ",") + `]}`
	if err := json.Unmarshal(processLine(tooManyFiles), &errResp); err != nil {
		t.Fatalf("failed to unmarshal error response: %v", err)
	}
	if errResp.Error.Code != "LIMIT_EXCEEDED" || errResp.Error.Message != "file count limit exceeded: 5001 > 5000" {
		t.Fatalf("expected the shared file count limit message, got %+v", errResp.Error)
	}

	mods := make([]string, 0, 5001)
	for i := 0; i < 5001; i++ {
		mods = append(mods, `{"relativePath":"m`+strconv.Itoa(i)+`/go.mod","content":"module m\n"}`)
	}
	errResp = errorResponse{}
	tooManyMods := `{"id":"l2","type":"analyze","files":[{"path":"main.go","content":"package main\n"}],"moduleFiles":[` + strings.Join(mods, ",") + `]}`
	if err := json.Unmarshal(processLine(tooManyMods), &errResp); err != nil {
		t.Fatalf("failed to unmarshal error response: %v", err)
	}
	if errResp.Error.Code != "LIMIT_EXCEEDED" || errResp.Error.Message != "module file count limit exceeded: 5001 > 5000" {
		t.Fatalf("expected the module file count limit message, got %+v", errResp.Error)
	}
}

// A response line the adapter would reject (its default line cap is 64 MiB)
// is replaced by a short LIMIT_EXCEEDED error that echoes the id.
func TestOversizedResponseIsReplacedByLimitExceeded(t *testing.T) {
	result := analyze.Result{State: "partial", Warnings: []string{strings.Repeat("w", 61_000_000)}}
	payload := buildResponse(json.RawMessage(`"big"`), result)
	if len(payload) > 1_000 {
		t.Fatalf("expected a short error line, got %d bytes", len(payload))
	}
	var errResp errorResponse
	if err := json.Unmarshal(payload, &errResp); err != nil {
		t.Fatalf("failed to unmarshal error response: %v", err)
	}
	if errResp.Status != "error" || errResp.Error.Code != "LIMIT_EXCEEDED" || string(errResp.ID) != `"big"` {
		t.Fatalf("expected LIMIT_EXCEEDED for id big, got %+v", errResp)
	}
}

// containsTurkishLetter reports whether s contains a Turkish-specific letter
// (listed as code points so this source stays free of them); worker output
// that reaches users and agents must be plain English.
func containsTurkishLetter(s string) bool {
	for _, r := range s {
		switch r {
		case 0x00e7, 0x011f, 0x0131, 0x00f6, 0x015f, 0x00fc,
			0x00c7, 0x011e, 0x0130, 0x00d6, 0x015e, 0x00dc:
			return true
		}
	}
	return false
}

func TestWorkerMessagesAreEnglish(t *testing.T) {
	// Protocol error: path traversal in files[].
	traversalReq := `{"id":"e1","type":"analyze","files":[{"path":"../main.go","content":"package main\n"}]}`
	var errResp errorResponse
	if err := json.Unmarshal(processLine(traversalReq), &errResp); err != nil {
		t.Fatalf("failed to unmarshal error response: %v", err)
	}
	if errResp.Error.Code != "INVALID_ARGUMENT" || errResp.Error.Message != "Source path escapes the workspace root: ../main.go" {
		t.Fatalf("expected English traversal message, got %+v", errResp.Error)
	}

	// Protocol error: missing id.
	errResp = errorResponse{}
	if err := json.Unmarshal(processLine(`{"type":"analyze","files":[{"path":"main.go","content":"package main\n"}]}`), &errResp); err != nil {
		t.Fatalf("failed to unmarshal error response: %v", err)
	}
	if errResp.Error.Message != "the id field is required" {
		t.Fatalf("expected English missing-id message, got %+v", errResp.Error)
	}

	// Evidence rationales of a successful analysis (verified and unresolved calls).
	req := `{"id":"e2","type":"analyze","files":[{"path":"main.go","content":"package main\n\nfunc helper() {}\n\nfunc main() {\n\thelper()\n\tunknownThing()\n}\n"}]}`
	out := processLine(req)
	var resp workerResponse
	if err := json.Unmarshal(out, &resp); err != nil {
		t.Fatalf("failed to unmarshal response: %v", err)
	}
	foundVerified := false
	for _, e := range resp.Edges {
		if e.Kind == "CALLS" && e.To.QualifiedName == "main.helper" && e.Resolution == "verified" {
			for _, ev := range e.Evidence {
				if strings.Contains(ev.Rationale, "resolved with go/ast to a function defined in package 'main' in the same directory (verified)") {
					foundVerified = true
				}
			}
		}
	}
	if !foundVerified {
		t.Fatalf("expected English verified CALLS rationale, got %s", string(out))
	}
	if containsTurkishLetter(string(out)) {
		t.Fatalf("worker response contains Turkish text: %s", string(out))
	}
}

func TestResponseDeclaresImportEdgesAndEmitsGraphFacts(t *testing.T) {
	req := `{"id":"gf1","type":"analyze","protocolVersion":"1","files":[` +
		`{"path":"util/u.go","content":"package util\ntype Base struct{}\nfunc Help() {}\n"},` +
		`{"path":"util/u_test.go","content":"package util\nimport \"testing\"\ntype T2 struct{ Base }\nfunc TestHelp(t *testing.T) { Help() }\n"}],` +
		`"moduleFiles":[{"relativePath":"go.mod","content":"module example.com/demo\n"}]}`
	var resp workerResponse
	if err := json.Unmarshal(processLine(req), &resp); err != nil {
		t.Fatalf("failed to unmarshal response: %v", err)
	}
	if !resp.Capabilities.ImportEdges {
		t.Fatalf("importEdges capability must be true")
	}
	if !contains(resp.UnsupportedConstructs, "interface-satisfaction") {
		t.Fatalf("interface satisfaction (IMPLEMENTS) must be declared unsupported: %v", resp.UnsupportedConstructs)
	}
	kinds := map[string]bool{}
	for _, e := range resp.Edges {
		kinds[e.Kind] = true
	}
	for _, kind := range []string{"IMPORTS", "INHERITS", "TESTS", "CALLS", "CONTAINS"} {
		if !kinds[kind] {
			t.Fatalf("expected a %s edge in the response, got kinds %v", kind, kinds)
		}
	}
	testNode := false
	for _, n := range resp.Nodes {
		if n.Kind == "Test" && n.QualifiedName == "util.TestHelp" {
			testNode = true
		}
	}
	if !testNode {
		t.Fatalf("expected the Test node util.TestHelp")
	}
}

func contains(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

// WP9c: attributes.cyclomatic is an integer on the wire, absent for a body-less
// declaration, and the analyzer version that enters the fingerprint moved with it.
func TestResponseCarriesCyclomaticAndTheBumpedAnalyzerVersion(t *testing.T) {
	req := `{"id":"cc1","type":"analyze","protocolVersion":"1","files":[` +
		`{"path":"m/m.go","content":"package m\nfunc f(a, b bool) int {\n\tif a && b {\n\t\treturn 1\n\t}\n\treturn 0\n}\nfunc ext(x int) int\n"}]}`
	out := processLine(req)
	var resp workerResponse
	if err := json.Unmarshal(out, &resp); err != nil {
		t.Fatalf("failed to unmarshal response: %v", err)
	}
	if resp.Worker.AnalyzerVersion != "0.2.0" {
		t.Fatalf("analyzer version must be bumped to 0.2.0, got %q", resp.Worker.AnalyzerVersion)
	}
	if !strings.Contains(string(out), `"qualifiedName":"m.f","language":"go","relativePath":"m/m.go","span":{"startLine":2,"endLine":7},"attributes":{"cyclomatic":3}`) {
		t.Fatalf("expected an integer cyclomatic of 3 on m.f, got %s", string(out))
	}
	for _, n := range resp.Nodes {
		if n.Kind == "Function" && n.QualifiedName == "m.ext" {
			if _, has := n.Attributes["cyclomatic"]; has {
				t.Fatalf("body-less declaration must carry no cyclomatic key: %+v", n.Attributes)
			}
		}
	}
}
