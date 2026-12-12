// analyze.go — go/parser + go/ast ile graph çıkarımı (M1-Go).
//
// Çıkarım disiplini (PROTOCOL.md resolution tablosu — dürüstlük sözleşmesi):
//   - Aynı package içindeki tanımlı fonksiyona bare-ident çağrı → verified
//     (go/ast declaration eşleşmesi; kaynak-içi sembol).
//   - Package-qualified çağrı (pkg.Func; pkg analiz setindeki package) →
//     heuristic + ambiguity (go/types semantik çözümleme YOK — ad kuralı).
//   - Import local adı eşleşen / analiz seti dışı package çağrısı →
//     heuristic + UnknownExternal (çağrı metni hedef olarak temsil edilir).
//   - Benzersiz metot adı → heuristic; birden çok aday → unresolved +
//     aday listesi; arayüz metodu adı → heuristic + UnknownExternal.
//   - Hiç eşleşmeyen ifade → unresolved + UnknownExternal (çağrı metni);
//     uydurma hedef ÜRETİLMEZ.
//
// Determinizm: dosyalar relativePath sıralı işlenir; node/edge/evidence
// kanonik anahtarla sıralanır; saat okunmaz; map yineleme sırası çıktıya
// sırtlanmaz (tüm çıktı kümeleri sıralanır).
package analyze

import (
	"fmt"
	"go/token"
)

// SourceFile — worker'a gelen tek kaynak dosya (hash'i main hesaplar).
type SourceFile struct {
	RelativePath string
	Content      string
	SourceHash   string
}

// ModuleFile — opsiyonel go.mod dosya girdisi (modül yolu → tam import çözümlemesi).
type ModuleFile struct {
	RelativePath string
	Content      string
}

// Analyze sonucu — main bu alanları doğrudan Response'a kopyalar.
type Result struct {
	State         string // "ready" | "partial"
	CoverageRatio float64
	Warnings      []string
	Diagnostics   []Diagnostic
	Nodes         []Node
	Edges         []Edge
	Evidence      []Evidence // kept edge kanıtlarının dedupe edilmiş listesi
}

// Analyze — verilen dosyalar (relativePath sıralı) üzerinden graph üretir.
// maxNodes ≤ 0 → MaxResponseNodes uygulanır.
func Analyze(files []SourceFile, maxNodes int) Result {
	return AnalyzeWithModules(files, nil, maxNodes)
}

// AnalyzeWithModules — verilen Go kaynak dosyaları ve opsiyonel go.mod
// dosyaları üzerinden graph üretir.
func AnalyzeWithModules(files []SourceFile, moduleFiles []ModuleFile, maxNodes int) Result {
	if len(files) > 1 {
		// Savunma katmanı: main zaten sıralar; determinizm için burada da.
		for i := 1; i < len(files); i++ {
			for j := i; j > 0 && files[j].RelativePath < files[j-1].RelativePath; j-- {
				files[j], files[j-1] = files[j-1], files[j]
			}
		}
	}
	budget := maxNodes
	if budget <= 0 || budget > MaxResponseNodes {
		budget = MaxResponseNodes
	}

	modRoots := parseModuleFiles(moduleFiles)
	workRoots := parseWorkFiles(moduleFiles)
	fset := token.NewFileSet()

	// 1) Parse + declaration toplama (dosya sıralı, belge sıralı).
	ws := parseWorkspaceFiles(fset, files, modRoots, workRoots)
	diagnostics := ws.diagnostics

	// 2) Dizin+paket anahtarlı indeksler.
	idx := buildWorkspaceIndex(&ws, modRoots, workRoots)

	// 3-5) Node/edge/warning toplayıcı + CONTAINS kenarları.
	gb := newGraphBuilder(fset)
	gb.emitContainsEdges(ws.funcs, ws.types, idx.typeIndex)

	// 6) CALLS + ROUTES_TO — gövde gezinmesi (derinlik ölçümlü).
	actx := &analysisContext{
		fset:                 fset,
		modRoots:             modRoots,
		workRoots:            workRoots,
		pkgFuncs:             idx.pkgFuncs,
		pkgsByDir:            idx.pkgsByDir,
		importablePkgs:       idx.importablePkgs,
		importablePkgsByName: idx.importablePkgsByName,
		methodsByName:        idx.methodsByName,
		ifaceMethods:         idx.ifaceMethods,
		typeIndex:            idx.typeIndex,
		addNode:              gb.addNode,
		addEdge:              gb.addEdge,
		addWarning:           gb.addWarning,
		declSpan:             gb.declSpan,
		pkgRouters:           buildPkgRouters(ws.fileCtxs),
	}
	actx.mounts, actx.mountedNames = buildMountIndex(actx, ws.fileCtxs)
	actx.helpers = buildHelpers(actx, ws.funcs, ws.fileCtxs)
	// Phase order is a priority order: the shared response budget is spent by
	// the body edges (CALLS / ROUTES_TO / TESTS) first, then by the file-level
	// IMPORTS and INHERITS edges. A budget cut therefore removes the later,
	// lower-value phase, never the calls.
	diagnostics = extractBodyEdges(actx, gb, ws.funcs, diagnostics)
	emitImportEdges(actx, gb, ws.fileCtxs)
	emitInheritsEdges(actx, gb, ws.types, idx.typeIndex)
	diagnostics = truncationDiagnostics(gb, diagnostics) // after the LAST emitting phase

	// 7) Kanonik sıralama + node bütçesi + evidence birleşimi.
	return gb.finalizeResult(diagnostics, budget)
}

func extractBodyEdges(
	actx *analysisContext,
	gb *graphBuilder,
	funcs []*funcInfo,
	diagnostics []Diagnostic,
) []Diagnostic {
	flagDepth := func(fctx *fileCtx) {
		if fctx.depthFlagged {
			return
		}
		fctx.depthFlagged = true
		diagnostics = append(diagnostics, Diagnostic{
			RelativePath: fctx.relativePath,
			Code:         "GO_AST_DEPTH",
			Message:      fmt.Sprintf("AST traversal depth %d exceeded; deep bodies were not included in call extraction", MaxAstDepth),
			Line:         0,
		})
		gb.addWarning(fmt.Sprintf("%s: bodies exceeding the AST depth limit were skipped (%s)", AnalyzerID, fctx.relativePath))
	}
	for _, fi := range funcs {
		if gb.sizeBudget.exceeded {
			break // nothing more can be admitted
		}
		if fi.decl.Body == nil {
			continue
		}
		// One walk per body measures the depth and counts the decision points
		// (cached: the cyclomatic attribute was computed with the node).
		if fi.scan().maxDepth > MaxAstDepth {
			flagDepth(fi.file)
			continue
		}
		calls := collectCallExprs(fi.decl.Body)
		// One environment per call site of a router-group helper, otherwise one.
		var envs []*routeEnv
		if len(calls) > 0 {
			envs = actx.helpers.envsOf(actx, fi)
		}
		matches := make([]*routeMatch, len(calls))
		spans := make([]spanKey, 0, len(calls))
		for i, call := range calls {
			matches[i] = envs[0].matchRoute(call)
			if key, ok := quotedTextSpan(actx.fset, fi.file.content, call, matches[i]); ok {
				spans = append(spans, key)
			}
		}
		fi.file.prepareSpanDigests(spans)
		for i, call := range calls {
			if gb.sizeBudget.exceeded {
				break
			}
			if matches[i] != nil {
				handleRoute(actx, fi, matches[i], call)
				for _, env := range envs[1:] {
					if again := env.matchRoute(call); again != nil {
						handleRoute(actx, fi, again, call)
					}
				}
				continue
			}
			resolveAndAddCallEdge(actx, fi, call)
		}
	}
	actx.flushRoutes()
	return diagnostics
}

// truncationDiagnostics appends RESPONSE_TRUNCATED when the size budget was
// spent. It must run after the LAST emitting phase so a cut in any phase
// (calls, imports, embedding) is reported, never silent.
func truncationDiagnostics(gb *graphBuilder, diagnostics []Diagnostic) []Diagnostic {
	if !gb.sizeBudget.exceeded {
		return diagnostics
	}
	return append(diagnostics, Diagnostic{
		RelativePath: "",
		Code:         "RESPONSE_TRUNCATED",
		Message: fmt.Sprintf(
			"response size budget exceeded (%d bytes of nodes, edges, evidence and warnings); further nodes, edges, evidence and warnings were not emitted (no dangling edges)",
			MaxResponseBytes,
		),
		Line: 0,
	})
}
