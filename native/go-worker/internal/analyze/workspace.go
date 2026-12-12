// workspace.go — AST file parsing, source span hashing, and workspace symbol indexing.
package analyze

import (
	"crypto/sha256"
	"fmt"
	"go/ast"
	"go/parser"
	"go/scanner"
	"go/token"
	"io"
	"sort"
	"strconv"
	"strings"
)

type fileCtx struct {
	relativePath string
	dir          string
	content      string
	hash         string
	pkgName      string
	pkgNameText  string // boundName(pkgName), quoted by every verified call of the file
	pkgKey       pkgKey
	imports      map[string]importSpec // import local adı → importSpec ("_"/"." hariç)
	importList   []importSpec
	dotImports   []importSpec // dot-imported packages (`import . "pkg"`)
	f            *ast.File
	// gated — why the file's membership in its package depends on the build
	// configuration (buildctx.go); "" when it does not.
	gated string
	// gate — the build-constraint terms that gate the file (gateset.go).
	gate buildGate
	// noScopes — the file was parsed without object resolution (see parseWorkspaceFiles).
	noScopes bool
	// dotAnalysed — the file dot-imports a package of the analysed set: an identifier it
	// uses may be a declaration of that package (route_operands.go reads it as untraceable).
	dotAnalysed bool
	// dotLibrary — the file dot-imports a package outside the analysed set (a library).
	dotLibrary bool
	// outsidePattern — the file lies in a directory that `./...` skips (testdata, vendor, _x, .x).
	outsidePattern bool
	testing        *testingBinding // cached "testing" import binding (test_funcs.go)
	depthFlagged   bool
	tr             *tracer // the package-wide index of the mount trace (route_trace.go)
	// spanDigests — digests of the call-expression texts of this file that
	// exceed MaxRenderedTextBytes, keyed by byte range (see prepareSpanDigests).
	spanDigests map[spanKey]string
	// hashedBytes — bytes hashed for content digests (MaxHashedBytesPerFile);
	// hashBudgetSpent is sticky, so the cut is deterministic.
	hashedBytes     int
	hashBudgetSpent bool
}

// spanKey — the byte range [start, end) of a source text in its file.
type spanKey struct {
	start int
	end   int
}

// exprSpan — the byte range of e in content.
func exprSpan(fset *token.FileSet, content string, e ast.Expr) (spanKey, bool) {
	start := fset.Position(e.Pos())
	end := fset.Position(e.End())
	if !start.IsValid() || !end.IsValid() || end.Offset < start.Offset || end.Offset > len(content) {
		return spanKey{}, false
	}
	return spanKey{start: start.Offset, end: end.Offset}, true
}

// prepareSpanDigests computes the digests of the given long texts. Texts that
// share a start offset — a call chain a(x)()() or a(x).b().c(), whose callee
// texts are successive prefixes of one span — are hashed in one pass of a
// running SHA-256 instead of once each from the start, so the cost is linear
// in the span instead of quadratic. A text longer than MaxHashedTextBytes, or
// any long text once the file has hashed MaxHashedBytesPerFile bytes, gets a
// digest of its file and byte range instead. Starts are processed in source
// order, so which texts fall past the bound is deterministic.
func (f *fileCtx) prepareSpanDigests(spans []spanKey) {
	endsByStart := map[int][]int{}
	for _, s := range spans {
		if s.end-s.start <= MaxRenderedTextBytes {
			continue
		}
		if _, done := f.spanDigests[s]; done {
			continue
		}
		endsByStart[s.start] = append(endsByStart[s.start], s.end)
	}
	starts := make([]int, 0, len(endsByStart))
	for start := range endsByStart {
		starts = append(starts, start)
	}
	sort.Ints(starts)
	for _, start := range starts {
		ends := endsByStart[start]
		sort.Ints(ends)
		f.hashSpans(start, ends)
	}
}

// hashSpans records the digests of [start, end) for ascending ends.
func (f *fileCtx) hashSpans(start int, ends []int) {
	if f.spanDigests == nil {
		f.spanDigests = map[spanKey]string{}
	}
	h := sha256.New()
	written := start
	for _, end := range ends {
		key := spanKey{start: start, end: end}
		if _, done := f.spanDigests[key]; done {
			continue
		}
		if f.hashBudgetSpent || end-start > MaxHashedTextBytes || f.hashedBytes+(end-written) > MaxHashedBytesPerFile {
			if end-start <= MaxHashedTextBytes {
				f.hashBudgetSpent = true
			}
			f.spanDigests[key] = rangeDigest(f, key)
			continue
		}
		_, _ = io.WriteString(h, f.content[written:end])
		f.hashedBytes += end - written
		written = end
		f.spanDigests[key] = digestHex12(h.Sum(nil))
	}
}

// rangeDigest — the digest of a text too long to hash, taken over its file
// (path and content hash) and byte range, which identify it exactly.
func rangeDigest(f *fileCtx, key spanKey) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf(
		"go-worker source range\x00%s\x00%s\x00%d\x00%d", f.relativePath, f.hash, key.start, key.end,
	)))
	return digestHex12(sum[:])
}

// spanDigest — the digest of a long text (computed on demand when it was not
// prepared).
func (f *fileCtx) spanDigest(key spanKey) string {
	if digest, ok := f.spanDigests[key]; ok {
		return digest
	}
	f.hashSpans(key.start, []int{key.end})
	return f.spanDigests[key]
}

// sourceText — the source text of e bounded at MaxRenderedTextBytes: a
// longer text becomes its prefix, "...#" and the first 12 hex digits of the
// SHA-256 of the full text (the same form as boundText).
func sourceText(fset *token.FileSet, f *fileCtx, e ast.Expr) string {
	key, ok := exprSpan(fset, f.content, e)
	if !ok {
		return ""
	}
	text := f.content[key.start:key.end]
	if len(text) <= MaxRenderedTextBytes {
		return text
	}
	return cutPrefix(text, MaxRenderedTextBytes) + "...#" + f.spanDigest(key)
}

type funcInfo struct {
	file   *fileCtx
	decl   *ast.FuncDecl
	pkg    string
	pkgKey pkgKey
	name   string
	recv   string // "" → top-level func; değilse alıcı tip adı
	qname  string
	isTest bool // `go test` unit test (TestXxx / FuzzXxx in a _test.go file): a Test node
	// testCandidate — why a function of the shape of a test is NOT a Test node: its file depends on the
	// build configuration or lies in a directory that `./...` skips (the runner may not collect it).
	testCandidate string
	// scanned — the cached walk over the body (depth + decision points); see complexity.go.
	scanned *bodyScan
}

type typeInfo struct {
	file   *fileCtx
	spec   *ast.TypeSpec
	pkg    string
	pkgKey pkgKey
	name   string
	qname  string
	kind   string // Class | Interface | Type
}

func funcKind(fi *funcInfo) string {
	switch {
	case fi.recv != "":
		return "Method"
	case fi.isTest:
		return "Test"
	}
	return "Function"
}

func receiverTypeName(fd *ast.FuncDecl) string {
	if fd.Recv == nil || len(fd.Recv.List) == 0 {
		return ""
	}
	t := fd.Recv.List[0].Type
	for {
		switch v := t.(type) {
		case *ast.StarExpr:
			t = v.X
		case *ast.IndexExpr:
			t = v.X
		case *ast.IndexListExpr:
			t = v.X
		case *ast.ParenExpr:
			t = v.X
		case *ast.Ident:
			return v.Name
		default:
			return ""
		}
	}
}

type parsedWorkspace struct {
	fileCtxs    []*fileCtx
	funcs       []*funcInfo
	types       []*typeInfo
	diagnostics []Diagnostic
	importCount int
	// testMainDirs — the directories whose TestMain can exit before m.Run (testmain.go).
	testMainDirs map[string]bool
}

// parseWorkspaceFiles — Phase 1: parse files and collect imports, functions, and types.
func parseWorkspaceFiles(fset *token.FileSet, files []SourceFile, modRoots []goModRoot, workRoots []goWorkRoot) parsedWorkspace {
	var out parsedWorkspace
	for _, sf := range files {
		ctx := &fileCtx{
			relativePath: sf.RelativePath,
			dir:          pkgDirOf(sf.RelativePath),
			content:      sf.Content,
			hash:         sf.SourceHash,
			imports:      map[string]importSpec{},
		}
		out.fileCtxs = append(out.fileCtxs, ctx)
		parsed, err := parser.ParseFile(fset, sf.RelativePath, sf.Content, 0)
		if err != nil && strings.Contains(err.Error(), "exceeded max scope depth during object resolution") {
			// Object resolution gives up on a body nested deeper than its scope limit (and
			// then drops every declaration): parse again without it. The scopes of such a
			// file are unknown, so none of its identifiers is taken to be package-level.
			parsed, err = parser.ParseFile(fset, sf.RelativePath, sf.Content, parser.SkipObjectResolution)
			ctx.noScopes = true
		}
		if err != nil {
			if list, ok := err.(scanner.ErrorList); ok {
				for _, e := range list {
					line := 0
					if e.Pos.IsValid() {
						line = e.Pos.Line
					}
					// A parser message can quote a token literal of any length.
					out.diagnostics = append(out.diagnostics, Diagnostic{
						RelativePath: sf.RelativePath,
						Code:         "GOPARSE",
						Message:      boundExprText(e.Msg),
						Line:         line,
					})
				}
			} else {
				out.diagnostics = append(out.diagnostics, Diagnostic{
					RelativePath: sf.RelativePath,
					Code:         "GOPARSE",
					Message:      boundExprText(err.Error()),
					Line:         0,
				})
			}
		}
		if parsed == nil {
			continue
		}
		ctx.f = parsed
		ctx.outsidePattern = skippedByPackagePattern(sf.RelativePath, modRoots)
		ctx.pkgName = parsed.Name.Name
		ctx.pkgNameText = boundName(ctx.pkgName)
		ctx.pkgKey = pkgKey{dir: ctx.dir, name: ctx.pkgName}
		for _, imp := range parsed.Imports {
			pathValue, uerr := strconv.Unquote(imp.Path.Value)
			if uerr != nil {
				continue
			}
			local := ""
			aliased := false
			if imp.Name != nil {
				local = imp.Name.Name
				aliased = true
			}
			if local == "" {
				local = pathValue
				if idx := strings.LastIndex(local, "/"); idx >= 0 {
					local = local[idx+1:]
				}
			}
			if local == "." && pathValue != "" && pathValue != "C" {
				out.importCount++
				spec := newImportSpec(out.importCount, ".", pathValue, true, modRoots, workRoots, ctx.dir)
				ctx.dotImports = append(ctx.dotImports, spec)
				if spec.modMatched {
					ctx.dotAnalysed = true
				} else {
					ctx.dotLibrary = true
				}
			}
			if local != "_" && local != "." && local != "" {
				out.importCount++
				spec := newImportSpec(out.importCount, local, pathValue, aliased, modRoots, workRoots, ctx.dir)
				ctx.imports[local] = spec
				ctx.importList = append(ctx.importList, spec)
				// A major-version path ("…/echo/v4", "…/chi/v5") declares the package
				// under the name of the element before the version (the module
				// convention): the file calls it `echo`, `chi`.
				if !aliased && !spec.modMatched {
					if versionless := versionlessName(pathValue); versionless != "" {
						if _, taken := ctx.imports[versionless]; !taken {
							out.importCount++
							ctx.imports[versionless] = newImportSpec(out.importCount, versionless, pathValue, false, modRoots, workRoots, ctx.dir)
						}
					}
				}
			}
		}
		_, importsC := ctx.imports["C"]
		ctx.gated = gateReason(sf.RelativePath, sf.Content, importsC)
		goMinor := 0
		if root := governingRoot(modRoots, ctx.dir); root != nil {
			goMinor = root.goMinor
		}
		if work := governingWork(workRoots, ctx.dir); work != nil && work.goMinor > goMinor {
			goMinor = work.goMinor
		}
		ctx.gate = fileGate(sf.RelativePath, sf.Content, importsC, goMinor)
		for _, decl := range parsed.Decls {
			switch d := decl.(type) {
			case *ast.FuncDecl:
				recv := receiverTypeName(d)
				fi := &funcInfo{file: ctx, decl: d, pkg: ctx.pkgName, pkgKey: ctx.pkgKey, name: d.Name.Name, recv: recv}
				if isTestMain(ctx, d) && testMainExitsEarly(ctx, d) {
					if out.testMainDirs == nil {
						out.testMainDirs = map[string]bool{}
					}
					out.testMainDirs[ctx.dir] = true
				}
				if isGoTestFunc(ctx, d) {
					switch {
					case ctx.gated != "":
						fi.testCandidate = ctx.gated
					case ctx.outsidePattern:
						fi.testCandidate = gateTestDir
					default:
						fi.isTest = true
					}
				}
				// Qualified names are bounded once here; lookups use the raw names.
				if recv != "" {
					fi.qname = boundName(ctx.pkgName + "." + recv + "." + d.Name.Name)
				} else {
					fi.qname = boundName(ctx.pkgName + "." + d.Name.Name)
				}
				out.funcs = append(out.funcs, fi)
			case *ast.GenDecl:
				if d.Tok != token.TYPE {
					continue
				}
				for _, spec := range d.Specs {
					ts, ok := spec.(*ast.TypeSpec)
					if !ok {
						continue
					}
					ti := &typeInfo{file: ctx, spec: ts, pkg: ctx.pkgName, pkgKey: ctx.pkgKey, name: ts.Name.Name, qname: boundName(ctx.pkgName + "." + ts.Name.Name)}
					switch ts.Type.(type) {
					case *ast.StructType:
						ti.kind = "Class"
					case *ast.InterfaceType:
						ti.kind = "Interface"
					default:
						ti.kind = "Type"
					}
					out.types = append(out.types, ti)
				}
			}
		}
	}
	for _, fi := range out.funcs {
		if fi.isTest && out.testMainDirs[fi.file.dir] {
			fi.isTest, fi.testCandidate = false, gateTestMain
		}
	}
	return out
}

type workspaceIndex struct {
	pkgFuncs             map[pkgKey]map[string][]*funcInfo
	methodsByName        map[string][]*funcInfo
	ifaceMethods         map[string][]string
	typeIndex            map[pkgKey]map[string]*typeInfo
	pkgsByDir            map[string][]pkgKey
	importablePkgs       []pkgKey
	importablePkgsByName map[string][]pkgKey
}

// buildWorkspaceIndex — Phase 2: build directory+package keyed indexes.
// Aynı dizindeki çok-dosyalı paketler birleşir, farklı dizinlerdeki aynı adlı
// paketler asla karışmaz.
func buildWorkspaceIndex(ws *parsedWorkspace, modRoots []goModRoot, workRoots []goWorkRoot) workspaceIndex {
	pkgFuncs := map[pkgKey]map[string][]*funcInfo{} // pkgKey(dir, name) → top-level func adı → bildirimler (derleme kısıtıyla birden çok olabilir)
	methodsByName := map[string][]*funcInfo{}       // metot adı → adaylar (belge sıralı)
	ifaceMethods := map[string][]string{}           // arayüz metodu adı → arayüz qname'leri
	typeIndex := map[pkgKey]map[string]*typeInfo{}
	pkgsByDirSet := map[string]map[pkgKey]bool{}
	importablePkgSet := map[pkgKey]bool{}

	// A file that depends on the build configuration can only join the package of
	// the files that every configuration compiles (a second package name in one
	// directory is not a valid build), so when a directory has such files the package
	// names of the other files alone decide (a `//go:build ignore` generator of
	// `package main` next to a library does not make the directory ambiguous).
	ungatedDirs := map[string]bool{}
	for _, ctx := range ws.fileCtxs {
		if ctx.f != nil && ctx.pkgName != "" && ctx.gated == "" && !strings.HasSuffix(ctx.pkgName, "_test") {
			ungatedDirs[ctx.dir] = true
		}
	}
	for _, ctx := range ws.fileCtxs {
		if ctx.f == nil || ctx.pkgName == "" {
			continue
		}
		if !strings.HasSuffix(ctx.pkgName, "_test") {
			if ctx.gated != "" && ungatedDirs[ctx.dir] && !pkgNameOfUngated(ws.fileCtxs, ctx.dir, ctx.pkgName) {
				continue
			}
			if pkgsByDirSet[ctx.dir] == nil {
				pkgsByDirSet[ctx.dir] = map[pkgKey]bool{}
			}
			pkgsByDirSet[ctx.dir][ctx.pkgKey] = true
			if ctx.pkgName != "main" {
				importablePkgSet[ctx.pkgKey] = true
			}
		}
	}

	pkgsByDir := map[string][]pkgKey{}
	for dir, set := range pkgsByDirSet {
		list := make([]pkgKey, 0, len(set))
		for pk := range set {
			list = append(list, pk)
		}
		sort.Slice(list, func(i, j int) bool {
			if list[i].dir != list[j].dir {
				return list[i].dir < list[j].dir
			}
			return list[i].name < list[j].name
		})
		pkgsByDir[dir] = list
	}

	importablePkgs := make([]pkgKey, 0, len(importablePkgSet))
	for pk := range importablePkgSet {
		importablePkgs = append(importablePkgs, pk)
	}
	sort.Slice(importablePkgs, func(i, j int) bool {
		if importablePkgs[i].dir != importablePkgs[j].dir {
			return importablePkgs[i].dir < importablePkgs[j].dir
		}
		return importablePkgs[i].name < importablePkgs[j].name
	})

	importablePkgsByName := map[string][]pkgKey{}
	for _, pk := range importablePkgs {
		importablePkgsByName[pk.name] = append(importablePkgsByName[pk.name], pk)
	}

	// Unaliased import'larda dizin adı ile beyan edilen package adı farklıysa
	// (ör. my-pkg dizininde `package mypkg` veya `/v2` sürüm yolu), go.mod ile
	// çözülen paketin beyan edilen adını da dosyanın import tablosuna bağla.
	for _, ctx := range ws.fileCtxs {
		for _, spec := range ctx.importList {
			if spec.aliased {
				continue
			}
			if spec.modMatched {
				if dirPkgs := pkgsByDir[spec.modDir]; len(dirPkgs) == 1 {
					declared := dirPkgs[0].name
					if declared != "" && declared != "_" && declared != "." {
						if _, exists := ctx.imports[declared]; !exists {
							ws.importCount++
							ctx.imports[declared] = newImportSpec(ws.importCount, declared, spec.importPath, false, modRoots, workRoots, ctx.dir)
						}
					}
				}
			}
		}
	}

	for _, ti := range ws.types {
		if typeIndex[ti.pkgKey] == nil {
			typeIndex[ti.pkgKey] = map[string]*typeInfo{}
		}
		typeIndex[ti.pkgKey][ti.name] = ti
		if ti.kind != "Interface" {
			continue
		}
		it, ok := ti.spec.Type.(*ast.InterfaceType)
		if !ok {
			continue
		}
		for _, field := range it.Methods.List {
			for _, nm := range field.Names {
				ifaceMethods[nm.Name] = append(ifaceMethods[nm.Name], ti.qname)
			}
		}
	}
	for _, fi := range ws.funcs {
		if fi.recv == "" {
			m := pkgFuncs[fi.pkgKey]
			if m == nil {
				m = map[string][]*funcInfo{}
				pkgFuncs[fi.pkgKey] = m
			}
			m[fi.name] = append(m[fi.name], fi)
		} else {
			methodsByName[fi.name] = append(methodsByName[fi.name], fi)
		}
	}

	return workspaceIndex{
		pkgFuncs:             pkgFuncs,
		methodsByName:        methodsByName,
		ifaceMethods:         ifaceMethods,
		typeIndex:            typeIndex,
		pkgsByDir:            pkgsByDir,
		importablePkgs:       importablePkgs,
		importablePkgsByName: importablePkgsByName,
	}
}

// boundLocally — whether id is bound by a declaration inside a function (a
// parameter, named result, local variable or constant, local type, type
// parameter, `for` / `if` / `switch` / `select` binding) and so hides the
// package-level and imported name of the same spelling. The scopes come from
// go/parser object resolution (the rules of "Declarations and scope" in the
// language specification): an identifier it resolves to the file's own
// package scope, or does not resolve (another file of the package, an import,
// the universe), is not bound locally.
func (f *fileCtx) boundLocally(id *ast.Ident) bool {
	if id == nil || f.f == nil {
		return false
	}
	if f.noScopes {
		return true // the scopes are unknown: nothing is proven to be package-level
	}
	if id.Obj == nil {
		return false
	}
	return f.f.Scope == nil || f.f.Scope.Lookup(id.Name) != id.Obj
}

// versionlessName — for an import path that ends in a major-version element
// (`/v2`, `/v10`), the element before it; "" otherwise.
func versionlessName(importPath string) string {
	elements := strings.Split(importPath, "/")
	if len(elements) < 2 {
		return ""
	}
	last := elements[len(elements)-1]
	if len(last) < 2 || last[0] != 'v' {
		return ""
	}
	for _, r := range last[1:] {
		if r < '0' || r > '9' {
			return ""
		}
	}
	return elements[len(elements)-2]
}

// pkgNameOfUngated — a file of dir that every configuration compiles declares the package name.
func pkgNameOfUngated(files []*fileCtx, dir, name string) bool {
	for _, f := range files {
		if f.dir == dir && f.gated == "" && f.pkgName == name {
			return true
		}
	}
	return false
}
