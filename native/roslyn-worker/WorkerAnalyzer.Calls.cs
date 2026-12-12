using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* Faz 2: çağrılar, nesne oluşturma ve sembol çözümleme                */
    /* ------------------------------------------------------------------ */

    /**
     * Analiz bağlamı. Sınıf (record değil), çünkü gezinme sırasında mutasyon
     * durumu taşır: derinlik tanısının dosya başına tek kez verilmesi.
     */
    private sealed class CallContext
    {
        public CallContext(
            SourceEntry entry,
            IReadOnlyList<SourceEntry> entries,
            SemanticModel model,
            GraphAssembler assembler,
            SymbolRegistry registry,
            List<DiagnosticOut> diagnostics)
        {
            Entry = entry;
            Entries = entries;
            Model = model;
            Assembler = assembler;
            Registry = registry;
            Diagnostics = diagnostics;
        }

        public SourceEntry Entry { get; }
        public IReadOnlyList<SourceEntry> Entries { get; }
        public SemanticModel Model { get; }
        public GraphAssembler Assembler { get; }
        public SymbolRegistry Registry { get; }
        public List<DiagnosticOut> Diagnostics { get; }

        /** Derinlik sınırı tanısı dosya başına yalnızca bir kez verilir. */
        public bool DepthReported { get; set; }
    }

    private static void VisitCalls(
        SourceEntry entry,
        IReadOnlyList<SourceEntry> entries,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry,
        List<DiagnosticOut> diagnostics)
    {
        var context = new CallContext(entry, entries, model, assembler, registry, diagnostics);
        VisitNode(context, entry.Tree.GetRoot(), null, depth: 0);
    }

    private static void VisitNode(CallContext context, SyntaxNode node, NodeRecord? caller, int depth)
    {
        if (context.Assembler.ResponseBudgetExceeded)
        {
            return; // nothing more could be emitted (F9)
        }

        if (depth > MaxTraversalDepth)
        {
            ReportDepthExceeded(context, node);
            return; // derin alt ağaç atlanır
        }

        var currentCaller = CallerFor(context, node) ?? caller;

        if (node is InvocationExpressionSyntax invocation)
        {
            TryMinimalApiRoute(context, invocation, currentCaller);
            EmitCall(context, invocation, currentCaller);
        }
        else if (node is ObjectCreationExpressionSyntax or ImplicitObjectCreationExpressionSyntax)
        {
            EmitCreation(context, node, currentCaller);
        }

        foreach (var child in node.ChildNodes())
        {
            VisitNode(context, child, currentCaller, depth + 1);
        }
    }

    /** Derinlik aşımı tanısı: dosya başına bir kez (CallContext.DepthReported). */
    private static void ReportDepthExceeded(CallContext context, SyntaxNode node)
    {
        if (context.DepthReported)
        {
            return;
        }

        context.DepthReported = true;
        var lineSpan = context.Entry.Tree.GetLineSpan(node.Span);
        AddMandatoryDiagnostic(context.Diagnostics, context.Assembler, new DiagnosticOut
        {
            RelativePath = context.Entry.RelativePath,
            Code = "ADAPTER_INTERNAL",
            Message = $"AST traversal depth exceeded the {MaxTraversalDepth} limit; deep subtrees were skipped",
            Line = lineSpan.IsValid ? lineSpan.StartLinePosition.Line + 1 : 0,
        });
        context.Assembler.AddWarning(
            $"AST depth limit exceeded: {context.Entry.RelativePath} (deep subtrees skipped)");
    }

    private static NodeRecord? CallerFor(CallContext context, SyntaxNode node)
    {
        ISymbol? symbol = node switch
        {
            MethodDeclarationSyntax m => (ISymbol?)context.Model.GetDeclaredSymbol(m),
            ConstructorDeclarationSyntax c => (ISymbol?)context.Model.GetDeclaredSymbol(c),
            PropertyDeclarationSyntax p => (ISymbol?)context.Model.GetDeclaredSymbol(p),
            AccessorDeclarationSyntax acc when acc.Parent?.Parent is PropertyDeclarationSyntax p2 =>
                (ISymbol?)context.Model.GetDeclaredSymbol(p2),
            LocalFunctionStatementSyntax lf => (ISymbol?)context.Model.GetDeclaredSymbol(lf),
            _ => null,
        };
        return symbol is null ? null : RegistryLookup(context, symbol);
    }

    private static NodeRecord? RegistryLookup(CallContext context, ISymbol symbol)
    {
        if (context.Registry.TryGetValue(symbol, out var hit))
        {
            return hit;
        }

        var original = symbol.OriginalDefinition;
        if (!SymbolEqualityComparer.Default.Equals(original, symbol) &&
            context.Registry.TryGetValue(original, out var originalHit))
        {
            return originalHit;
        }

        return null;
    }

    private static NodeRecord? RegistryLookupPlain(SymbolRegistry registry, ISymbol symbol)
    {
        if (registry.TryGetValue(symbol, out var hit))
        {
            return hit;
        }

        var original = symbol.OriginalDefinition;
        return !SymbolEqualityComparer.Default.Equals(original, symbol) && registry.TryGetValue(original, out var originalHit)
            ? originalHit
            : null;
    }

    private static void EmitCall(CallContext context, InvocationExpressionSyntax invocation, NodeRecord? caller)
    {
        if (caller is null)
        {
            // Çağıran bağlamı modellenmeyen çağrılar (top-level ifadeler,
            // alan başlatıcıları) bu dilimde CALLS kenarı üretmez (TS
            // adapter'daki "modül üstü çağrılar" kuralıyla aynı).
            return;
        }

        var expressionText = CapText(invocation.Expression.ToString().Trim());
        var info = context.Model.GetSymbolInfo(invocation);

        if (info.Symbol is null && info.CandidateSymbols.Length > 0)
        {
            EmitUnresolvedCall(context, caller, invocation, expressionText, BoundedAmbiguity(
                info.CandidateSymbols,
                "Overload ambiguity; the semantic model could not select a single candidate."));
            return;
        }

        if (info.Symbol is null)
        {
            EmitUnresolvedCall(context, caller, invocation, expressionText, null);
            return;
        }

        var inRegion = IsConfigurationDependent(context.Entry, invocation);
        var viaAlias = !inRegion && IsAliasConfigurationDependent(context.Model, context.Entries, invocation.Expression);
        var otherReason = inRegion || viaAlias ? null : context.Entry.PathUncertain ? PathUncertainReason : RemovedCallReason(context.Model, invocation);
        var gated = inRegion || viaAlias || otherReason is not null;

        if (IsDelegateInvoke(info.Symbol) && info.Symbol is IMethodSymbol delegateInvoke)
        {
            EmitDelegateCall(context, invocation, caller, delegateInvoke, gated, viaAlias, otherReason);
            return;
        }

        var target = ResolveTargetRecord(context, info.Symbol);
        if (target is not null)
        {
            var polymorphic = TryResolvePolymorphicDispatch(context, invocation, info.Symbol, target);
            var isHeuristic = gated || polymorphic is not null;
            AmbiguityOut? ambiguity = null;
            string rationale;
            if (polymorphic is not null)
            {
                ambiguity = gated
                    ? new AmbiguityOut
                    {
                        Candidates = polymorphic.Candidates,
                        Reason = $"{polymorphic.Reason} Also gated: {GatedAmbiguity(viaAlias, target.Node.QualifiedName, otherReason).Reason}",
                    }
                    : polymorphic;
                rationale = $"CALLS: the polymorphic call expression in {caller.Node.QualifiedName} bound statically to {target.Node.QualifiedName}, which dispatches dynamically at run time (heuristic).";
            }
            else if (gated)
            {
                ambiguity = GatedAmbiguity(viaAlias, target.Node.QualifiedName, otherReason);
                rationale = $"CALLS: the call expression in {caller.Node.QualifiedName} was resolved to symbol {target.Node.QualifiedName} by the Roslyn semantic model, but it stands in a conditional-compilation region, is bound through a using alias that one declares, is removed or omitted by the compiler in some builds, or stands in a file the project may not compile (heuristic).";
            }
            else
            {
                rationale = $"CALLS: the call expression in {caller.Node.QualifiedName} was resolved to symbol {target.Node.QualifiedName} by the Roslyn semantic model (verified).";
            }

            AddCallEdges(context, caller, target, isHeuristic ? "heuristic" : "verified",
                SpanEvidence(context.Entry, invocation, "semantic-symbol", rationale),
                ambiguity, inWorkspace: true);
            return;
        }

        // Semantik çözümleme var ama hedef analiz setinin dışında: açık
        // UnknownExternal node + checker dayanaklı verified kenar (TS
        // adapter ile aynı kural).
        var externalName = ExternalQualifiedName(info.Symbol);
        var external = context.Assembler.EnsureExternal(externalName);
        AddCallEdges(context, caller, external, gated ? "heuristic" : "verified",
            SpanEvidence(context.Entry, invocation, "semantic-symbol",
                $"CALLS: the call in {caller.Node.QualifiedName} was resolved to symbol {externalName} outside the analysis set; the external source is represented as an explicit UnknownExternal node{(gated ? ", and it is not proven in every build: a conditional-compilation region, a using alias that one declares, a removed or omitted call, or a file the project may not compile (heuristic)" : string.Empty)}."),
            gated ? GatedAmbiguity(viaAlias, externalName, otherReason) : null, inWorkspace: false);
    }

    private static AmbiguityOut GatedAmbiguity(bool viaAlias, string candidate, string? otherReason = null) =>
        viaAlias ? AliasAmbiguity(candidate) : otherReason is not null ? ReasonAmbiguity(otherReason, candidate) : ConfigurationAmbiguity(candidate);

    private static void EmitCreation(CallContext context, SyntaxNode creation, NodeRecord? caller)
    {
        if (caller is null)
        {
            return;
        }

        var expressionText = CapText(creation.ToString().Trim());
        var info = context.Model.GetSymbolInfo(creation);

        if (info.Symbol is null && info.CandidateSymbols.Length > 0)
        {
            EmitUnresolvedCall(context, caller, creation, expressionText, BoundedAmbiguity(
                info.CandidateSymbols,
                "Constructor overload ambiguity; the semantic model could not select a single candidate."));
            return;
        }

        var ctor = info.Symbol as IMethodSymbol;
        var containingType = ctor?.ContainingType;
        if (containingType is null)
        {
            EmitUnresolvedCall(context, caller, creation, expressionText, null);
            return;
        }

        // new X() hedefi TS adapter kuralıyla kurulan SINIFIN kendisidir.
        var inRegion = IsConfigurationDependent(context.Entry, creation);
        var viaAlias = !inRegion && IsAliasConfigurationDependent(context.Model, context.Entries, (creation as ObjectCreationExpressionSyntax)?.Type);
        var otherReason = inRegion || viaAlias ? null : context.Entry.PathUncertain ? PathUncertainReason : null;
        var gated = inRegion || viaAlias || otherReason is not null;
        var target = ResolveTargetRecord(context, containingType);
        if (target is not null)
        {
            AddCallEdges(context, caller, target, gated ? "heuristic" : "verified",
                SpanEvidence(context.Entry, creation, "semantic-symbol",
                    gated
                        ? $"CALLS: the object creation in {caller.Node.QualifiedName} was resolved to class {target.Node.QualifiedName}, but it is not proven in every build: a conditional-compilation region, a using alias that one declares, or a file the project may not compile (semantic-symbol, heuristic)."
                        : $"CALLS: the object creation in {caller.Node.QualifiedName} was resolved to class {target.Node.QualifiedName} (semantic-symbol, verified)."),
                gated ? GatedAmbiguity(viaAlias, target.Node.QualifiedName, otherReason) : null, inWorkspace: true);
            return;
        }

        var externalName = ExternalQualifiedName(containingType);
        var external = context.Assembler.EnsureExternal(externalName);
        AddCallEdges(context, caller, external, gated ? "heuristic" : "verified",
            SpanEvidence(context.Entry, creation, "semantic-symbol",
                $"CALLS: the object creation in {caller.Node.QualifiedName} was resolved to class {externalName} outside the analysis set; the external source is represented as an explicit UnknownExternal node{(gated ? ", and it is not proven in every build: a conditional-compilation region, a using alias that one declares, a removed or omitted call, or a file the project may not compile (heuristic)" : string.Empty)}."),
            gated ? GatedAmbiguity(viaAlias, externalName, otherReason) : null, inWorkspace: false);
    }

    private static void EmitUnresolvedCall(
        CallContext context,
        NodeRecord caller,
        SyntaxNode callSite,
        string callText,
        AmbiguityOut? ambiguity)
    {
        var target = context.Assembler.EnsureExternal(callText);
        AddCallEdges(context, caller, target, "unresolved",
            SpanEvidence(context.Entry, callSite, "ast-span",
                $"CALLS: the call '{callText}' in {caller.Node.QualifiedName} could not be resolved; marked unresolved on an explicit UnknownExternal node instead of a fabricated target."),
            ambiguity, inWorkspace: false);
        context.Assembler.AddWarning(
            $"CALLS unresolved: {context.Entry.RelativePath} '{callText}' (unresolved, UnknownExternal node emitted)");
    }

    /**
     * Adds the CALLS edge of one call site. When the caller is a test method (its
     * node is the Test node, see RegisterTestMethod) a verified call to an
     * in-workspace target also adds the TESTS edge, as in the TypeScript adapter.
     * A target that is itself a test node gets none (decided by node, which is
     * decided by symbol identity: an overload that merely shares a test's name is
     * a Method node and keeps its TESTS edge). A test recognised only by attribute
     * simple name yields `heuristic` TESTS edges: the call is proven, the test
     * status is not.
     */
    private static void AddCallEdges(
        CallContext context,
        NodeRecord caller,
        NodeRecord target,
        string resolution,
        EvidenceOut evidence,
        AmbiguityOut? ambiguity,
        bool inWorkspace)
    {
        AddCallEdgesFrom(context, caller, caller, target, resolution, evidence, ambiguity, inWorkspace);

        // The body of a test method of a base class is the body of each Test node
        // that runs it in a derived class: the same calls, counted under each of them.
        foreach (var alias in caller.TestAliases)
        {
            AddCallEdgesFrom(context, alias, caller, target, resolution, evidence, ambiguity, inWorkspace);
        }
    }

    private static void AddCallEdgesFrom(
        CallContext context,
        NodeRecord callerNode,
        NodeRecord bodyOwner,
        NodeRecord target,
        string resolution,
        EvidenceOut evidence,
        AmbiguityOut? ambiguity,
        bool inWorkspace)
    {
        if (!ReferenceEquals(callerNode, bodyOwner))
        {
            evidence = new EvidenceOut
            {
                Kind = evidence.Kind,
                Span = evidence.Span,
                AnalyzerId = evidence.AnalyzerId,
                AnalyzerVersion = evidence.AnalyzerVersion,
                Rationale = evidence.Rationale.Replace(bodyOwner.Node.QualifiedName, callerNode.Node.QualifiedName, StringComparison.Ordinal),
            };
        }

        context.Assembler.AddEdge("CALLS", callerNode, target, resolution, evidence, ambiguity);
        if (callerNode.Test is not { } test ||
            !inWorkspace ||
            resolution == "unresolved" ||
            target.Node.RelativePath is null ||
            target.Test is not null)
        {
            return;
        }

        // The TESTS edge is as certain as both of its parts: the call (verified unless it
        // stands in a conditional-compilation region) and the test (verified unless it was
        // recognised only by an attribute simple name, or stands in such a region).
        var verifiedTest = test.Resolution == "verified" && resolution == "verified";
        var testName = callerNode.Node.QualifiedName;
        context.Assembler.AddEdge(
            "TESTS",
            callerNode,
            target,
            verifiedTest ? "verified" : "heuristic",
            new EvidenceOut
            {
                Kind = evidence.Kind,
                Span = evidence.Span,
                AnalyzerId = ProtocolConstants.AnalyzerId,
                AnalyzerVersion = ProtocolConstants.AnalyzerVersion,
                Rationale = verifiedTest
                    ? $"TESTS: the call in test {testName} was resolved to symbol {target.Node.QualifiedName} by the Roslyn semantic model (verified)."
                    : $"TESTS: the call in test {testName} was resolved to symbol {target.Node.QualifiedName} by the Roslyn semantic model, but {(test.Resolution == "verified" ? (ambiguity?.Reason ?? "the call target is not statically proven") : test.Reason)} (heuristic).",
            },
            verifiedTest ? null : (test.Resolution == "verified" ? ambiguity : TestHeuristicAmbiguity(test)));
    }

    private static NodeRecord? ResolveTargetRecord(CallContext context, ISymbol symbol)
    {
        var hit = RegistryLookup(context, symbol);
        if (hit is not null)
        {
            return hit;
        }

        var declaringReference = symbol.DeclaringSyntaxReferences.FirstOrDefault();
        if (declaringReference is null)
        {
            return null; // metadata sembolü — set dışı
        }

        // A member the compiler synthesizes (a delegate's `Invoke`, the `ToString`,
        // `Equals` and `GetHashCode` of a record, ECMA-334 §12.8.9.4 and the C# 9
        // record spec) has no declaration of its own: Roslyn reports the declaration
        // of its type as its syntax reference, but no node of the graph stands for it.
        // It is treated like a symbol outside the analysis set (an explicit
        // UnknownExternal node), never as a Method node that does not exist.
        if (symbol is IMethodSymbol { IsImplicitlyDeclared: true, MethodKind: not (MethodKind.Constructor or MethodKind.StaticConstructor) })
        {
            return null;
        }

        // Analiz setinde bildirilmiş ama registry'de yok: bildirimden türet.
        return DeriveRecord(context, symbol);
    }

    private static NodeRecord? DeriveRecord(CallContext context, ISymbol symbol)
    {
        string kind;
        string qualifiedName;

        switch (symbol)
        {
            case IMethodSymbol method when method.MethodKind is MethodKind.Constructor or MethodKind.StaticConstructor:
                return method.ContainingType is null ? null : DeriveRecord(context, method.ContainingType);

            case IMethodSymbol method when method.MethodKind == MethodKind.LocalFunction:
                kind = "Function";
                qualifiedName = MemberQualifiedName(CapText(method.ContainingType?.ToDisplayString() ?? "Program"), method.Name);
                break;

            case IMethodSymbol method:
                kind = "Method";
                qualifiedName = MemberQualifiedName(TypeQualifiedName(method.ContainingType), method.Name);
                break;

            case IPropertySymbol property:
                kind = "Method"; // property → Method yaklaşımı (PROTOCOL.md)
                qualifiedName = MemberQualifiedName(TypeQualifiedName(property.ContainingType), property.Name);
                break;

            case INamedTypeSymbol type:
                kind = CatalogKindOf(type);
                qualifiedName = TypeQualifiedName(type);
                break;

            default:
                return null;
        }

        var relativePath = RelativePathOfDeclaration(context.Entries, symbol);
        return WithSymbolDeclarationSpan(context.Assembler.EnsureNode(kind, qualifiedName, relativePath, null), context.Entries, symbol, relativePath);
    }

    private static string CatalogKindOf(INamedTypeSymbol type) => type.TypeKind switch
    {
        TypeKind.Interface => "Interface",
        TypeKind.Struct or TypeKind.Enum => "Type",
        TypeKind.Class when type.IsRecord && type.IsValueType => "Type",
        TypeKind.Class => "Class",
        _ => "Type",
    };

    private static string TypeQualifiedName(INamedTypeSymbol? type)
    {
        if (type is null)
        {
            return string.Empty;
        }

        if (type.ContainingType is not null)
        {
            // A nested type: the containing type's name already carries the namespace.
            return MemberQualifiedName(TypeQualifiedName(type.ContainingType), type.Name);
        }

        var owner = CapText(type.Name);
        var ns = type.ContainingNamespace;
        return ns is { IsGlobalNamespace: false } ? CapText($"{CapText(ns.ToDisplayString())}.{owner}") : owner;
    }

    /**
     * `Namespace.Type.Member` of a symbol outside the analysis set. TypeQualifiedName
     * already carries the namespace, so it is not prefixed a second time (that
     * produced names such as `System.System.Console.WriteLine`).
     */
    private static string ExternalQualifiedName(ISymbol symbol)
    {
        switch (symbol)
        {
            case IMethodSymbol method:
                return MemberQualifiedName(TypeQualifiedName(method.ContainingType), method.OriginalDefinition.Name);
            case IPropertySymbol property:
                return MemberQualifiedName(TypeQualifiedName(property.ContainingType), property.OriginalDefinition.Name);
            case INamedTypeSymbol type:
                return TypeQualifiedName(type);
            default:
                var ns = symbol.ContainingNamespace;
                return ns is { IsGlobalNamespace: false }
                    ? MemberQualifiedName(CapText(ns.ToDisplayString()), symbol.Name)
                    : CapText(symbol.Name);
        }
    }
}
