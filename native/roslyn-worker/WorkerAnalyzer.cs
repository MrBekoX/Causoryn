using System.Globalization;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

namespace Causoryn.RoslynWorker;

/**
 * Roslyn çekirdek çözümleyici — TŞ v2.1 §7 "C#/.NET ASP.NET Core → Roslyn
 * sidecar, L2 hedef, controller/minimal API L3" dilimi (sprint-2 / B1).
 *
 * Çıkarım disiplini (adapters/typescript/src/analyzer.ts ile aynı sözleşme):
 * - CONTAINS  : File → üst düzey tip bildirimi; Tip → üye Method (istek
 *               gereği property bildirimleri de Method düğümüyle eşlenir —
 *               property, CIL düzeyinde erişimci metotlarına çözülür; bu
 *               yaklaşım PROTOCOL.md'de belgelenmiştir).
 * - CALLS     : çağrı/nesne-oluşturma ifadeleri Roslyn semantic model ile
 *               hedef sembole çözümlenir (verified); çözümleme analizin
 *               DIŞINA taşarsa açık UnknownExternal node (checker dayanaklı
 *               verified); hiç çözümlenemezse UnknownExternal + unresolved —
 *               uydurma kenar YOK (TŞ §8 resolution kuralı).
 * - ROUTES_TO : ASP.NET Core controller öznitelikleri ([Route]/[HttpGet]...)
 *               ve minimal API MapGet/MapPost... çağrı kalıbı → Endpoint
 *               node + Endpoint → handler kenarı (route-attribute kanıtı).
 *               Öznitelik/uzantı tipi semantic model ile Microsoft.* köküne
 *               çözülürse verified; yalnızca bilinen ad kuralı varsa
 *               heuristic + açık ambiguity (TŞ §8: "bilinen kural ama kesin
 *               çözümleme yok").
 *
 * Invariant'lar (TŞ §8): (i) verified kenar ≥1 kanıt; (ii) dangling edge
 * yok — dış kaynaklar açık UnknownExternal node; (iv/vi) deterministik
 * çıktı — girdi sıralanır, çıktı kanonik anahtarla sıralanır, saat okunmaz.
 *
 * Hata izolasyonu: tek dosyadaki sorun analizi düşürmez; tanılar dosya
 * başına toplanır, status "partial" bildirilir.
 */
public static partial class WorkerAnalyzer
{
    /** Bu dilimde modellenmeyen dil yapıları (TŞ §7 C# satırı: reflection, dynamic DI, source generators). */
    private static readonly string[] UnsupportedConstructs =
    {
        "reflection/dynamic-dispatch",
        "dynamic-di-configuration",
        "source-generators",
        "function-local-declarations",
        "inline-anonymous-route-handlers",
        "constructor-initializer-chains",
        "field-initializer-calls",
        "convention-routing-templates",
    };

    /**
     * AST gezinme derinlik üst sınırı (denetim bulgusu düzeltmesi):
     * sınırsız özyineleme patolojik derin AST'de StackOverflowException
     * üretir (.NET'te yakalanamaz, süreç ölür). Sınır aşımında alt ağaç
     * atlanır, ADAPTER_INTERNAL tanısı + uyarı verilir ve analiz
     * "partial" olarak raporlanır — "tek dosyadaki sorun analizi
     * düşürmez" hedefiyle (sınıf başlığı) uyumlu. Çöküş kanıtı: eski
     * binary 5000 katmanlı ifadede 0xC00000FD ile ölmüştü; yeni kod aynı
     * girdide tanı üretip yanıtı döner (tests/roslyn-worker.test.ts).
     */
    private const int MaxTraversalDepth = 1000;

    /* ------------------------------------------------------------------ */
    /* Paylaşılan kayıt yapıları                                           */
    /* ------------------------------------------------------------------ */

    private sealed record SourceEntry(string RelativePath, string SourceHash, SyntaxTree Tree, ConditionalRegions Regions, bool CompileUncertain = false, string? OwnerPath = null, bool PathUncertain = false);

    private sealed record NodeRecord(NodeRefOut Ref, NodeOut Node, string Key)
    {
        /** Set on a Test node by RegisterTestMethod: how its method was recognised as a test. */
        public TestInfo? Test { get; set; }

        /**
         * Declaration syntax of a Function/Method/Test node (overloads and partial
         * parts of one node are several): the input of AttachCyclomatic. A set, so a
         * declaration that is reached twice counts once and adding stays O(1).
         */
        public HashSet<SyntaxNode> Declarations { get; } = new();

        /**
         * Test nodes of the derived classes that run this method's test too (a test
         * method of a base class runs once per concrete derived class). The calls in the
         * method's body are the calls of each of them (see AddCallEdges).
         */
        public List<NodeRecord> TestAliases { get; } = new();
    }

    /**
     * The nodes of declared symbols, plus the test facts the declaration walk needs
     * before it registers a method: how every attributed method was recognised as a
     * test (CollectTestDetections) and the assemblies whose MSTest 4 discovery fails.
     */
    private sealed class SymbolRegistry : Dictionary<ISymbol, NodeRecord>
    {
        public SymbolRegistry()
            : base(SymbolEqualityComparer.Default)
        {
        }

        /** Test methods by their declared (definition) symbol. */
        public Dictionary<IMethodSymbol, TestDetection> Detections { get; } = new(SymbolEqualityComparer.Default);

        /** Assemblies in which MSTest 4 fails discovery as a whole (an invalid test class or test method exists). */
        public HashSet<IAssemblySymbol> FailedMsTestAssemblies { get; } = new(SymbolEqualityComparer.Default);

        /** The first invalid MSTest member of each such assembly, for the warning. */
        public Dictionary<IAssemblySymbol, string> FailedMsTestMembers { get; } = new(SymbolEqualityComparer.Default);

        /** Every class declared in the analysis set, with the file of its declaration (the derived classes of a test base). */
        public List<(SourceEntry Entry, INamedTypeSymbol Type)> Classes { get; } = new();

        /** Every concrete class or struct declared in the analysis set (CHA override & interface implementation index). */
        public List<INamedTypeSymbol> ConcreteTypes { get; } = new();

        /** Precomputed CHA dispatch map (built once after Phase 1 declarations). */
        public DispatchIndex Dispatch { get; set; } = DispatchIndex.Empty;

        /** Cached `[assembly: DiscoverInternals]` lookup per assembly (CS-02). */
        public Dictionary<IAssemblySymbol, bool> DiscoverInternalsByAssembly { get; } = new(SymbolEqualityComparer.Default);

        /** Types containing test methods or `[TestClass]`/`[TestFixture]` attributes (R-08 test-route exclusion). */
        public HashSet<INamedTypeSymbol> TestTypes { get; } = new(SymbolEqualityComparer.Default);

        /** Project paths declared as test projects in `.csproj` (`isTestProject: true`; R-08). */
        public HashSet<string> TestProjectPaths { get; } = new(StringComparer.Ordinal);

        /** SemanticModel lookup by SyntaxTree for cross-file route-group helper tracing. */
        public Func<SyntaxTree, SemanticModel>? ModelForTree { get; set; }

        /** Memoized return-prefix summaries for source route-builder helpers (bounds branching DAGs to O(V)). */
        public Dictionary<IMethodSymbol, GroupPrefix?> RouteBuilderHelperSummaries { get; } = new(SymbolEqualityComparer.Default);

        /** Active helper recursion stack for cycle detection during route-builder summary evaluation. */
        public HashSet<IMethodSymbol> ActiveRouteBuilderHelpers { get; } = new(SymbolEqualityComparer.Default);

        /** Minimal API registrations and route-group hand-overs, joined after every call is visited. */
        public MinimalRouteScope MinimalRoutes { get; } = new();
    }

    /* ------------------------------------------------------------------ */
    /* Ana giriş                                                           */
    /* ------------------------------------------------------------------ */

    public static WorkerResponse Analyze(WorkerRequest request)
    {
        ValidateRequest(request);

        // Güvenlik bulgusu 4: yanıt node bütçesi — istekteki opsiyonel
        // maxNodes veya sert tavan (ProtocolConstants.MaxResponseNodes).
        var nodeLimit = request.MaxNodes ?? ProtocolConstants.MaxResponseNodes;

        var assembler = new GraphAssembler(nodeLimit);
        var warnings = assembler.Warnings;

        // 0) Optional MSBuild project model: request-level validation (strict
        //    schema) before any parse, so a malformed model rejects the request.
        var projects = ProjectModel.Validate(request.Projects, warnings);

        // 1) Kaynaklar: yol normalizasyonu, çakışma reddi, deterministik sıra.
        //    Parse, dosya başına izole edilir: derin AST Roslyn parser'ında
        //    InsufficientExecutionStackException üretebilir (guard'lı, yakalanabilir);
        //    tek dosyanın sorunu analizi düşürmez (TŞ §5.1 / TS adapter kuralı).
        var entries = new List<SourceEntry>();
        var seenPaths = new HashSet<string>(StringComparer.Ordinal);
        // A file is parsed with the conditional compilation symbols of the project that owns
        // it (the configuration the adapter chose: Debug, the project's DefineConstants and
        // the target framework symbols); a file outside every project defines none.
        var projectByDirectory = projects.ToDictionary(p => p.Directory, StringComparer.Ordinal);
        var parseOptionsByProject = new Dictionary<string, CSharpParseOptions>(StringComparer.Ordinal);
        var projectByPath = projects.ToDictionary(p => p.Path, StringComparer.Ordinal);
        var notCompiled = new List<string>();
        var parseDiagnostics = new List<DiagnosticOut>();
        foreach (var file in request.Files!)
        {
            var relativePath = NormalizeRelativePath(file.Path);
            if (!seenPaths.Add(relativePath))
            {
                throw new ProtocolException(
                    ProtocolErrorCodes.InvalidArgument,
                    $"Same source path was given twice: {relativePath}");
            }

            // A file its project does not compile (Compile Remove, the SDK's default excludes) is no code of that
            // project: it is left out, so no declaration, call or test of it becomes a fact.
            var ownerPath = ProjectModel.OwningProject(relativePath, projectByDirectory);
            var owner = ownerPath is null ? null : projectByPath[ownerPath];
            if (owner is not null && owner.ExcludedSources.Contains(relativePath))
            {
                notCompiled.Add(relativePath);
                continue;
            }

            SyntaxTree tree;
            try
            {
                tree = CSharpSyntaxTree.ParseText(
                    file.Content,
                    ParseOptionsOf(relativePath, projectByDirectory, parseOptionsByProject),
                    path: relativePath);
            }
            catch (Exception ex)
            {
                parseDiagnostics.Add(new DiagnosticOut
                {
                    RelativePath = relativePath,
                    Code = "ADAPTER_INTERNAL",
                    Message = $"file could not be parsed and was removed from the analysis set: {ex.Message}",
                    Line = 0,
                });
                continue;
            }

            // Security finding F29: a file whose declarations nest deeper than
            // the limit never reaches the compiler (FirstMemberBeyondDeclarationLimit).
            var beyondLimit = FirstMemberBeyondDeclarationLimit(tree.GetRoot());
            if (beyondLimit is not null)
            {
                var lineSpan = tree.GetLineSpan(beyondLimit.Span);
                parseDiagnostics.Add(new DiagnosticOut
                {
                    RelativePath = relativePath,
                    Code = "ADAPTER_INTERNAL",
                    Message = $"declaration nesting depth exceeded the {MaxTraversalDepth.ToString(CultureInfo.InvariantCulture)} limit; the file was removed from the analysis set",
                    Line = lineSpan.IsValid ? lineSpan.StartLinePosition.Line + 1 : 0,
                });
                warnings.Add($"declaration depth limit exceeded: {relativePath} (file removed from the analysis set)");
                continue;
            }

            entries.Add(new SourceEntry(relativePath, Sha256Hex(file.Content), tree, ConditionalRegions.From(tree), owner?.CompileItemsUncertain == true || owner?.CompileUncertainSources.Contains(relativePath) == true, ownerPath, owner?.CompileUncertainSources.Contains(relativePath) == true));
        }

        if (notCompiled.Count > 0)
        {
            notCompiled.Sort(StringComparer.Ordinal);
            warnings.Add(
                $"{notCompiled.Count.ToString(CultureInfo.InvariantCulture)} source file(s) are not compiled by their project (Compile Remove, EnableDefaultCompileItems=false or a default exclude) and were left out of the analysis: {CapText(string.Join(", ", notCompiled.Take(8)))}{(notCompiled.Count > 8 ? ", ..." : string.Empty)}");
        }

        entries.Sort((a, b) => string.CompareOrdinal(a.RelativePath, b.RelativePath));

        // 2) Referanslar + derleme (bellek-içi; workspace'e dokunulmaz — ADR-008).
        var referencePaths = ReferenceResolver.Resolve(request.ReferenceDirs, "net10.0", warnings);
        var references = ReferenceResolver.LoadMetadataReferences(referencePaths, warnings);
        var compilationSets = BuildCompilations(entries, projects, references, warnings);

        // Response size budget (security finding F9): the envelope and the
        // request-level warnings so far are always emitted.
        assembler.ChargeMandatory(SerializedLength(CreateResponse(request.Id, string.Empty, 0d, new(), new(), new(), new(), new())) + EnvelopeReserveChars);
        foreach (var warning in warnings)
        {
            assembler.ChargeMandatory(SerializedLength(warning) + 1);
        }

        var compilationByTree = new Dictionary<SyntaxTree, CSharpCompilation>();
        foreach (var set in compilationSets)
        {
            foreach (var entry in set.Entries)
            {
                compilationByTree[entry.Tree] = set.Compilation;
            }
        }

        SemanticModel ModelFor(SourceEntry entry) => compilationByTree[entry.Tree].GetSemanticModel(entry.Tree);

        // 3) Tanılar: Roslyn 5.0 GetDiagnostics (parse+declaration+semantic+body).
        var diagnostics = CollectCompilationDiagnostics(
            entries, compilationSets, parseDiagnostics, assembler, warnings, out var droppedDiagnostics);

        var registry = new SymbolRegistry
        {
            ModelForTree = tree => compilationByTree[tree].GetSemanticModel(tree),
        };
        foreach (var project in projects)
        {
            if (project.IsTestProject)
            {
                registry.TestProjectPaths.Add(project.Path);
            }
        }

        /**
         * Aşama izolasyonu (TS adapter runPhase kuralı): tek dosyadaki
         * sorun — Roslyn semantic aşamalarının derinlik guard'ı dahil —
         * analizi düşürmez; ADAPTER_INTERNAL tanısı olarak toplanır ve
         * analiz partial olarak sürer.
         */
        void RunPhaseIsolated(SourceEntry phaseEntry, Action phase)
        {
            if (assembler.ResponseBudgetExceeded)
            {
                return; // nothing more could be emitted (F9)
            }

            try
            {
                phase();
            }
            catch (InsufficientExecutionStackException)
            {
                AddMandatoryDiagnostic(diagnostics, assembler, new DiagnosticOut
                {
                    RelativePath = phaseEntry.RelativePath,
                    Code = "ADAPTER_INTERNAL",
                    Message = "resolution phase hit the depth limit (InsufficientExecutionStackException); phase skipped for this file",
                    Line = 0,
                });
                AddMandatoryWarning(assembler, $"resolution depth limit: {phaseEntry.RelativePath} (phase skipped)");
            }
            catch (Exception ex)
            {
                AddMandatoryDiagnostic(diagnostics, assembler, new DiagnosticOut
                {
                    RelativePath = phaseEntry.RelativePath,
                    Code = "ADAPTER_INTERNAL",
                    Message = ex.Message,
                    Line = 0,
                });
                AddMandatoryWarning(assembler, $"resolution phase failed: {phaseEntry.RelativePath} ({ex.GetType().Name})");
            }
        }

        // 3.5) Test detection (and MSTest 4 discovery failures) of every file before any
        //      declaration is registered: whether a method is a Test node depends on
        //      its class and, for MSTest 4, on the other classes of its assembly.
        foreach (var entry in entries)
        {
            RunPhaseIsolated(entry, () => CollectTestDetections(entry, ModelFor(entry), registry));
        }

        foreach (var (assembly, description) in registry.FailedMsTestMembers.OrderBy(pair => pair.Key.Name, StringComparer.Ordinal))
        {
            assembler.AddWarning(
                $"MSTest 4 discovery of assembly '{assembly.Name}' fails as a whole ({description}; UTA001/UTA007): its MSTest tests are not listed as Test nodes, because the runner runs none of them");
        }

        // 4) Faz 1: bildirimler (CONTAINS + registry) — önce TÜM dosyalar,
        //    böylece çapraz-dosya sembol araması registry'de tam olur.
        foreach (var entry in entries)
        {
            RunPhaseIsolated(entry, () =>
            {
                var model = ModelFor(entry);
                var fileRecord = assembler.EnsureNode(
                    "File", entry.RelativePath, entry.RelativePath,
                    new Dictionary<string, object> { ["sourceHash"] = entry.SourceHash });
                WalkCompilationUnit(entry, fileRecord.Node, model, assembler, registry, diagnostics);
            });
        }

        // 4.2) The tests a concrete class inherits from its base classes (a Test node per derived class).
        if (registry.Detections.Count > 0)
        {
            try
            {
                RegisterInheritedTests(entries, assembler, registry);
            }
            catch (InsufficientExecutionStackException)
            {
                AddMandatoryWarning(assembler, "inherited tests were not resolved: the class hierarchy is too deep");
            }
        }

        // 4.5) Faz 1.5: Class Hierarchy Analysis (CHA — Dean et al. ECOOP 1995):
        //      INHERITS / IMPLEMENTS kenarları (tüm tipler registry'ye girdikten sonra).
        registry.Dispatch = BuildDispatchIndex(registry);
        foreach (var entry in entries)
        {
            RunPhaseIsolated(entry, () =>
            {
                var model = ModelFor(entry);
                ExtractTypeHierarchies(entry, entries, model, assembler, registry);
            });
        }

        // 5) Faz 2: çağrılar + minimal API rotaları (semantic model). Test
        //    yöntemleri (xUnit / NUnit / MSTest) 1. fazda Test node'u olarak
        //    kayıtlıdır; TESTS kenarları bu fazda, çağrıyla birlikte çıkar.
        foreach (var entry in entries)
        {
            RunPhaseIsolated(entry, () =>
            {
                var model = ModelFor(entry);
                VisitCalls(entry, entries, model, assembler, registry, diagnostics);
            });
        }

        // 5.5) Minimal API endpoints: every registration is known now, so the MapGroup prefixes
        //      (variables, chains, groups handed to extension methods) can be joined.
        FinishMinimalApiRoutes(registry, assembler);

        // 6) Faz 3: controller attribute routes (ControllerFeatureProvider / DefaultApplicationModelProvider rules),
        //    after the MVC settings they depend on (conventions, the Async suffix, where MapControllers mounts them) are read.
        var entryByTreeForRoutes = entries.ToDictionary(e => e.Tree);
        var mvcConfiguration = ScanMvcConfiguration(entries, ModelFor, RunPhaseIsolated, registry.TestProjectPaths);
        var (controllerMounts, planWarnings) = PlanControllerMounts(registry.MinimalRoutes, mvcConfiguration);
        var routeContext = new ControllerRouteContext
        {
            Assembler = assembler,
            Registry = registry,
            EntryByTree = entryByTreeForRoutes,
            ModelFor = ModelFor,
            Mvc = mvcConfiguration,
            Mounts = controllerMounts,
            PlanWarnings = planWarnings,
        };
        var seenControllers = new HashSet<INamedTypeSymbol>(SymbolEqualityComparer.Default);
        foreach (var (entry, classSymbol) in registry.Classes)
        {
            if (!seenControllers.Add(classSymbol.OriginalDefinition))
            {
                continue;
            }

            RunPhaseIsolated(entry, () => ExtractControllerRoutes(entry, classSymbol, routeContext));
        }

        // 6.5) Faz 4: dosya → dosya IMPORTS (semantic model ile çözülmüş tip
        //      başvuruları). Bilerek SON faz: yanıt bütçesi (F9) tükenirse önce
        //      bu yeni, ek olgular kesilir; CALLS / ROUTES_TO / TESTS (K-036) ve
        //      bildirimler öncelikli kalır. Kesim, son fazdan sonra aşağıda
        //      RESPONSE_TRUNCATED tanısıyla duyurulur.
        var entryByTree = entries.ToDictionary(e => e.Tree);
        foreach (var entry in entries)
        {
            RunPhaseIsolated(entry, () =>
            {
                var model = ModelFor(entry);
                ExtractImports(entry, entryByTree, model, assembler, diagnostics);
            });
        }

        // 6.8) Cyclomatic complexity (WP9c): after every phase that emits or derives
        //      Function/Method/Test nodes (the call phase derives the nodes of called
        //      local functions), so a nested node is known when its host is counted.
        AttachCyclomatic(assembler);

        // 7) Kanonik çıktı (TŞ §8 invariant iv/vi).
        if (assembler.ResponseBudgetExceeded || droppedDiagnostics > 0)
        {
            var parts = new List<string>();
            if (droppedDiagnostics > 0)
            {
                parts.Add($"{droppedDiagnostics.ToString(CultureInfo.InvariantCulture)} compiler diagnostics");
            }

            if (assembler.ResponseBudgetExceeded)
            {
                parts.Add("the excess nodes, edges, evidence and warnings");
            }

            diagnostics.Add(new DiagnosticOut
            {
                RelativePath = string.Empty,
                Code = "RESPONSE_TRUNCATED",
                Message = $"response size budget reached ({MaxResponseChars.ToString(CultureInfo.InvariantCulture)} serialized characters, at most {MaxDiagnosticResponseChars.ToString(CultureInfo.InvariantCulture)} of them for compiler diagnostics); {string.Join(" and ", parts)} were not emitted",
                Line = 0,
            });
        }

        if (assembler.Truncated)
        {
            // Güvenlik bulgusu 4: sessiz kesim yok — tanı düşer, status
            // aşağıdaki mevcut ifadeyle "partial" olur.
            diagnostics.Add(new DiagnosticOut
            {
                RelativePath = string.Empty,
                Code = "RESPONSE_TRUNCATED",
                Message = $"response node budget exceeded (maxNodes={nodeLimit.ToString(CultureInfo.InvariantCulture)}); excess nodes/edges were not emitted",
                Line = 0,
            });
        }

        var edges = assembler.SortedEdges();
        var verified = edges.Count(e => e.Resolution == "verified");
        var coverageRatio = edges.Count == 0
            ? 0d
            : Math.Round((double)verified * 10000d / edges.Count, 4, MidpointRounding.AwayFromZero) / 10000d;

        return CreateResponse(
            request.Id,
            diagnostics.Count > 0 ? "partial" : "ready",
            coverageRatio,
            warnings,
            diagnostics,
            assembler.SortedNodes(),
            edges,
            assembler.SortedDistinctEvidence());
    }

    private static WorkerResponse CreateResponse(
        JsonElement id,
        string status,
        double coverageRatio,
        List<string> warnings,
        List<DiagnosticOut> diagnostics,
        List<NodeOut> nodes,
        List<EdgeOut> edges,
        List<EvidenceOut> evidence) => new()
    {
        Id = id,
        Status = status,
        Worker = new WorkerInfo(),
        Capabilities = new CapabilitiesOut
        {
            AstParse = true,
            SymbolResolution = true,
            ContainsEdges = true,
            CallEdges = true,
            ImportEdges = true,
            FrameworkLinkers = false,
        },
        CoverageRatio = coverageRatio,
        UnsupportedConstructs = UnsupportedConstructs.ToList(),
        Warnings = warnings,
        Diagnostics = diagnostics,
        Nodes = nodes,
        Edges = edges,
        Evidence = evidence,
    };
}
