package analyze

import (
	"fmt"
	"strings"
	"testing"
)

// genWorkspace builds `files` Go files spread over `dirs` package directories
// of one module (example.com/m). Every file imports `importsPerFile` other
// package directories and declares three functions: A calls B and C of the
// same package (two verified CALLS edges per file).
func genWorkspace(files, dirs, importsPerFile int) ([]SourceFile, []ModuleFile) {
	out := make([]SourceFile, 0, files)
	for i := 0; i < files; i++ {
		dir := i % dirs
		n := i / dirs
		var b strings.Builder
		fmt.Fprintf(&b, "package pkg%03d\n\nimport (\n", dir)
		for k := 1; k <= importsPerFile; k++ {
			fmt.Fprintf(&b, "\t_ \"example.com/m/pkg%03d\"\n", (dir+k)%dirs)
		}
		b.WriteString(")\n\n")
		fmt.Fprintf(&b, "func A%d() { B%d(); C%d() }\nfunc B%d() {}\nfunc C%d() {}\n", n, n, n, n, n)
		out = append(out, file(fmt.Sprintf("pkg%03d/f%04d.go", dir, n), b.String()))
	}
	return out, []ModuleFile{goMod("go.mod", "example.com/m")}
}

func hasDiagnostic(res Result, code string) bool {
	for _, d := range res.Diagnostics {
		if d.Code == code {
			return true
		}
	}
	return false
}

// Import fan-out must not starve call extraction: CALLS are emitted before
// IMPORTS/INHERITS, so even a budget-exhausting import graph keeps every call.
func TestImportFanOutDoesNotStarveCalls(t *testing.T) {
	files, mods := genWorkspace(2400, 60, 8)
	res := AnalyzeWithModules(files, mods, 0)
	if got := len(edgesOfKind(res.Edges, EdgeCalls)); got != 4800 {
		t.Fatalf("expected 4800 CALLS edges, got %d (imports=%d, diagnostics=%v)", got, len(edgesOfKind(res.Edges, EdgeImports)), res.Diagnostics)
	}
	t.Logf("CALLS=%d IMPORTS=%d state=%s", len(edgesOfKind(res.Edges, EdgeCalls)), len(edgesOfKind(res.Edges, EdgeImports)), res.State)
	// 2400 files x 8 imports x 8 targets exceeds the shared budget on its own:
	// the IMPORTS phase is the one cut, and the cut is reported, never silent.
	if len(edgesOfKind(res.Edges, EdgeImports)) == 0 {
		t.Fatalf("expected IMPORTS edges")
	}
	if (res.State == "partial") != hasDiagnostic(res, "RESPONSE_TRUNCATED") {
		t.Fatalf("status %s must agree with the RESPONSE_TRUNCATED diagnostic (%v)", res.State, res.Diagnostics)
	}
}

// A workspace of the same size with one import per file fits the budget: every
// CALLS and capped IMPORTS edge is emitted and the result stays ready.
func TestModerateImportFanOutStaysReady(t *testing.T) {
	files, mods := genWorkspace(2400, 60, 1)
	res := AnalyzeWithModules(files, mods, 0)
	if got := len(edgesOfKind(res.Edges, EdgeCalls)); got != 4800 {
		t.Fatalf("expected 4800 CALLS edges, got %d", got)
	}
	if got := len(edgesOfKind(res.Edges, EdgeImports)); got != 2400*MaxImportTargetFiles {
		t.Fatalf("expected %d IMPORTS edges, got %d", 2400*MaxImportTargetFiles, got)
	}
	if res.State != "ready" || len(res.Diagnostics) != 0 {
		t.Fatalf("expected ready, got %s (%v)", res.State, res.Diagnostics)
	}
}

// When the budget does run out it is the later IMPORTS phase that is cut, the
// CALLS edges stay complete, and the truncation is reported.
func TestBudgetCutsImportsBeforeCallsAndReportsTruncation(t *testing.T) {
	files, mods := genWorkspace(5000, 100, 40)
	res := AnalyzeWithModules(files, mods, 0)
	if got := len(edgesOfKind(res.Edges, EdgeCalls)); got != 10000 {
		t.Fatalf("expected all 10000 CALLS edges, got %d", got)
	}
	if !hasDiagnostic(res, "RESPONSE_TRUNCATED") {
		t.Fatalf("a budget cut during the IMPORTS phase must raise RESPONSE_TRUNCATED (imports=%d)", len(edgesOfKind(res.Edges, EdgeImports)))
	}
	if res.State != "partial" {
		t.Fatalf("a truncated response is partial, got %s", res.State)
	}
}

func TestTruncationDiagnosticFollowsTheBudgetFlag(t *testing.T) {
	gb := newGraphBuilder(nil)
	if got := truncationDiagnostics(gb, nil); len(got) != 0 {
		t.Fatalf("no diagnostic while the budget holds, got %v", got)
	}
	gb.sizeBudget.exceeded = true
	got := truncationDiagnostics(gb, nil)
	if len(got) != 1 || got[0].Code != "RESPONSE_TRUNCATED" {
		t.Fatalf("expected one RESPONSE_TRUNCATED diagnostic, got %v", got)
	}
}

// A 70-file imported directory links the first files by sorted path, states the
// omitted count on the edge, and keeps the result "ready" (no result-wide warning).
func TestLargeImportedDirectoryKeepsStatusReady(t *testing.T) {
	files := []SourceFile{file("main.go", "package main\n\nimport \"example.com/m/big\"\n\nfunc main() {}\n")}
	for i := 0; i < 70; i++ {
		files = append(files, file(fmt.Sprintf("big/f%03d.go", i), "package big\n"))
	}
	res := AnalyzeWithModules(files, []ModuleFile{goMod("go.mod", "example.com/m")}, 0)
	var fromMain []Edge
	for _, e := range edgesOfKind(res.Edges, EdgeImports) {
		if e.From.QualifiedName == "main.go" {
			fromMain = append(fromMain, e)
		}
	}
	if len(fromMain) != MaxImportTargetFiles {
		t.Fatalf("expected %d IMPORTS edges, got %d", MaxImportTargetFiles, len(fromMain))
	}
	for i, e := range fromMain {
		if e.To != fileRef(fmt.Sprintf("big/f%03d.go", i)) {
			t.Fatalf("target %d must be the sorted prefix, got %v", i, e.To)
		}
		if e.Resolution != ResolutionVerified {
			t.Fatalf("still verified: %s", e.Resolution)
		}
		want := fmt.Sprintf("%d of 70", MaxImportTargetFiles)
		if !strings.Contains(e.Evidence[0].Rationale, want) || !strings.Contains(e.Evidence[0].Rationale, fmt.Sprintf("%d omitted", 70-MaxImportTargetFiles)) {
			t.Fatalf("rationale must state the cut (%q): %s", want, e.Evidence[0].Rationale)
		}
	}
	if res.State != "ready" || len(res.Warnings) != 0 || len(res.Diagnostics) != 0 {
		t.Fatalf("a capped fan-out must stay ready: %s warnings=%v diagnostics=%v", res.State, res.Warnings, res.Diagnostics)
	}
}

func TestMaxImportTargetFilesIsSmall(t *testing.T) {
	if MaxImportTargetFiles > 8 {
		t.Fatalf("the per-import fan-out must stay small, got %d", MaxImportTargetFiles)
	}
}

// A one-line import block repeating the same path adds no extra work or edges.
func TestDuplicateImportSpecsAreSkipped(t *testing.T) {
	var b strings.Builder
	b.WriteString("package main\n\nimport (")
	for i := 0; i < 2000; i++ {
		b.WriteString(" \"example.com/m/dep\";")
	}
	b.WriteString(" )\n")
	res := AnalyzeWithModules([]SourceFile{
		file("main.go", b.String()),
		file("dep/d.go", "package dep\n"),
	}, []ModuleFile{goMod("go.mod", "example.com/m")}, 0)
	imports := edgesOfKind(res.Edges, EdgeImports)
	if len(imports) != 1 || len(imports[0].Evidence) != 1 {
		t.Fatalf("expected one IMPORTS edge with one evidence record, got %d edges", len(imports))
	}
}
