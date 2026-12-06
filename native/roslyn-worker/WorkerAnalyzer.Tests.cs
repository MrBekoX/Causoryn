using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* Test yöntemleri → Test node (Method node'unun YERİNE) + Class       */
    /* CONTAINS Test. Çağrı gövdesinin tek çağıranı Test node'udur; TESTS  */
    /* kenarları çağrı aşamasında (WorkerAnalyzer.Calls.cs, AddCallEdges). */
    /* ------------------------------------------------------------------ */

    /**
     * Attribute types that make a method a test, by their metadata name, with the
     * framework label stored on the Test node (attributes.framework). A custom
     * attribute that derives from one of them (e.g. `[SkippableFact]`) counts too:
     * the base-type chain of the bound attribute class is walked.
     */
    private static readonly Dictionary<string, string> KnownTestAttributes = new(StringComparer.Ordinal)
    {
        ["Xunit.FactAttribute"] = "xunit",
        ["Xunit.TheoryAttribute"] = "xunit",
        ["NUnit.Framework.TestAttribute"] = "nunit",
        ["NUnit.Framework.TestCaseAttribute"] = "nunit",
        ["NUnit.Framework.TestCaseSourceAttribute"] = "nunit",
        ["NUnit.Framework.TheoryAttribute"] = "nunit",
        ["Microsoft.VisualStudio.TestTools.UnitTesting.TestMethodAttribute"] = "mstest",
        ["Microsoft.VisualStudio.TestTools.UnitTesting.DataTestMethodAttribute"] = "mstest",
    };

    /**
     * Fallback for an attribute whose type could not be bound (the test framework
     * package is not restored): the attribute's simple name (without the optional
     * `Attribute` suffix) maps to the attribute types it may stand for. Used only
     * when the semantic model produced no type, and labelled `heuristic`.
     */
    private static readonly Dictionary<string, string[]> TestAttributeSimpleNames = new(StringComparer.Ordinal)
    {
        ["Fact"] = new[] { "Xunit.FactAttribute" },
        ["Theory"] = new[] { "Xunit.TheoryAttribute", "NUnit.Framework.TheoryAttribute" },
        ["Test"] = new[] { "NUnit.Framework.TestAttribute" },
        ["TestCase"] = new[] { "NUnit.Framework.TestCaseAttribute" },
        ["TestCaseSource"] = new[] { "NUnit.Framework.TestCaseSourceAttribute" },
        ["TestMethod"] = new[] { "Microsoft.VisualStudio.TestTools.UnitTesting.TestMethodAttribute" },
        ["DataTestMethod"] = new[] { "Microsoft.VisualStudio.TestTools.UnitTesting.DataTestMethodAttribute" },
    };

    /** Upper bound of a base-type chain walked while matching an attribute class. */
    private const int MaxAttributeBaseChain = 64;

    private const string HeuristicTestReason =
        "The test attribute type could not be bound (test framework package not restored); recognised by the attribute simple name.";

    /** How a method was recognised as a test: `verified` (bound attribute type) or `heuristic` (attribute simple name only). */
    private sealed record TestInfo(string Resolution, IReadOnlyList<string> Candidates);

    private sealed record TestDetection(AttributeSyntax Attribute, string Resolution, string Framework, IReadOnlyList<string> Candidates);

    /** Ambiguity record of a heuristic test: the attribute types its simple name may stand for. */
    private static AmbiguityOut TestHeuristicAmbiguity(TestInfo test) => new()
    {
        Candidates = test.Candidates.Select(CapText).ToList(),
        Reason = HeuristicTestReason,
    };

    /**
     * Registers a method declaration: a recognised test method becomes a Test node
     * (RegisterTestMethod), every other method a Method node (RegisterMember).
     */
    private static void RegisterMethod(
        SourceEntry entry,
        MethodDeclarationSyntax method,
        string ownerQualifiedName,
        NodeRecord ownerRecord,
        SemanticModel model,
        GraphAssembler assembler,
        Dictionary<ISymbol, NodeRecord> registry)
    {
        if (method.AttributeLists.Count > 0 || method.Modifiers.Any(SyntaxKind.PartialKeyword))
        {
            var symbol = model.GetDeclaredSymbol(method);
            var detection = symbol is null ? null : DetectTestMethod(model, method, symbol);
            if (symbol is not null && detection is not null)
            {
                RegisterTestMethod(entry, method, symbol, detection, ownerQualifiedName, ownerRecord, assembler, registry);
                return;
            }
        }

        RegisterMember(entry, method, ownerQualifiedName, ownerRecord, "Method", method.Identifier.ValueText, model, assembler, registry);
    }

    /**
     * The Test node REPLACES the Method node of the test method (as in the Go,
     * Python and Rust sidecars): one node with the method's qualifiedName, kind
     * `Test`, contained by its class, and the only caller of the body's CALLS
     * edges. A partial method is one test: the node belongs to the implementing
     * part and both parts resolve to it (the attribute may sit on either part).
     */
    private static void RegisterTestMethod(
        SourceEntry entry,
        MethodDeclarationSyntax method,
        IMethodSymbol symbol,
        TestDetection detection,
        string ownerQualifiedName,
        NodeRecord ownerRecord,
        GraphAssembler assembler,
        Dictionary<ISymbol, NodeRecord> registry)
    {
        if (symbol.PartialImplementationPart is not null)
        {
            return; // the implementing part carries the node and registers this symbol too
        }

        var memberName = CapText(method.Identifier.ValueText);
        var qualifiedName = MemberQualifiedName(ownerQualifiedName, memberName);
        var record = assembler.EnsureNode(
            "Test",
            qualifiedName,
            entry.RelativePath,
            new Dictionary<string, object> { ["framework"] = detection.Framework });
        if (record.Test is null || (record.Test.Resolution != "verified" && detection.Resolution == "verified"))
        {
            record.Test = new TestInfo(detection.Resolution, detection.Candidates);
        }

        record.Declarations.Add(method);
        registry[symbol] = record;
        if (symbol.PartialDefinitionPart is { } definition)
        {
            registry[definition] = record;
        }

        WithDeclarationSpan(record, entry, method);
        var attributeName = CapText(detection.Attribute.Name.ToString().Trim());
        var verified = detection.Resolution == "verified";
        assembler.AddEdge(
            "CONTAINS",
            ownerRecord,
            record,
            detection.Resolution,
            SpanEvidence(
                entry,
                method,
                verified ? "semantic-symbol" : "ast-span",
                verified
                    ? $"CONTAINS: test definition '{qualifiedName}' inside the {ownerQualifiedName} declaration; attribute [{attributeName}] was resolved to a {detection.Framework} test attribute type by the Roslyn semantic model (verified)."
                    : $"CONTAINS: test definition '{qualifiedName}' inside the {ownerQualifiedName} declaration; attribute [{attributeName}] could not be bound, so the method was recognised by the attribute simple name (heuristic)."),
            verified ? null : TestHeuristicAmbiguity(record.Test));
    }

    /**
     * The test attribute of a method: on its own declaration or, for a partial
     * method, on the other part (which may live in another file of the same
     * compilation).
     */
    private static TestDetection? DetectTestMethod(SemanticModel model, MethodDeclarationSyntax method, IMethodSymbol symbol)
    {
        var own = method.AttributeLists.Count == 0 ? null : DetectTestAttribute(model, method);
        if (own is not null)
        {
            return own;
        }

        var partner = symbol.PartialImplementationPart ?? symbol.PartialDefinitionPart;
        if (partner?.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is not MethodDeclarationSyntax partnerSyntax ||
            partnerSyntax.AttributeLists.Count == 0 ||
            !model.Compilation.ContainsSyntaxTree(partnerSyntax.SyntaxTree))
        {
            return null;
        }

        return DetectTestAttribute(model.Compilation.GetSemanticModel(partnerSyntax.SyntaxTree), partnerSyntax);
    }

    private static TestDetection? DetectTestAttribute(SemanticModel model, MethodDeclarationSyntax method)
    {
        TestDetection? heuristic = null;
        foreach (var list in method.AttributeLists)
        {
            foreach (var attribute in list.Attributes)
            {
                var info = model.GetSymbolInfo(attribute);
                var constructor = info.Symbol as IMethodSymbol
                    ?? (info.CandidateSymbols.Length > 0 ? info.CandidateSymbols[0] as IMethodSymbol : null);
                var attributeClass = constructor?.ContainingType;
                if (attributeClass is not null && attributeClass.TypeKind != TypeKind.Error)
                {
                    var known = KnownTestAttributeOf(attributeClass);
                    if (known is not null)
                    {
                        return new TestDetection(attribute, "verified", KnownTestAttributes[known], new[] { known });
                    }

                    continue; // bound to a type that is not a test attribute
                }

                if (heuristic is null &&
                    TestAttributeSimpleNames.TryGetValue(SimpleAttributeName(attribute.Name), out var candidates))
                {
                    var frameworks = candidates.Select(c => KnownTestAttributes[c]).Distinct(StringComparer.Ordinal).ToList();
                    heuristic = new TestDetection(attribute, "heuristic", frameworks.Count == 1 ? frameworks[0] : "unknown", candidates);
                }
            }
        }

        return heuristic;
    }

    /** The known test attribute type `attributeClass` is or derives from, or null. */
    private static string? KnownTestAttributeOf(INamedTypeSymbol attributeClass)
    {
        var current = attributeClass;
        for (var i = 0; current is not null && i < MaxAttributeBaseChain; i += 1, current = current.BaseType)
        {
            if (current.ContainingType is null &&
                current.ContainingNamespace is { IsGlobalNamespace: false } ns)
            {
                var metadataName = $"{ns.ToDisplayString()}.{current.Name}";
                if (KnownTestAttributes.ContainsKey(metadataName))
                {
                    return metadataName;
                }
            }
        }

        return null;
    }

    /** Rightmost identifier of an attribute name, without the optional `Attribute` suffix. */
    private static string SimpleAttributeName(NameSyntax name)
    {
        var simple = name switch
        {
            QualifiedNameSyntax qualified => SimpleAttributeName(qualified.Right),
            AliasQualifiedNameSyntax aliased => SimpleAttributeName(aliased.Name),
            SimpleNameSyntax simpleName => simpleName.Identifier.ValueText,
            _ => string.Empty,
        };
        return simple.Length > "Attribute".Length && simple.EndsWith("Attribute", StringComparison.Ordinal)
            ? simple.Substring(0, simple.Length - "Attribute".Length)
            : simple;
    }
}
