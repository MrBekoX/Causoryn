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

    /** How a method was recognised as a test: `verified` (bound attribute type) or `heuristic` (attribute simple name only, or a conditional-compilation region). */
    private sealed record TestInfo(string Resolution, IReadOnlyList<string> Candidates, string Reason);

    /** `FrameworkAssembly` is the assembly that declares the bound attribute type (null when it could not be bound). */
    private sealed record TestDetection(AttributeSyntax Attribute, string Resolution, string Framework, IReadOnlyList<string> Candidates, string? FrameworkAssembly);

    /** Ambiguity record of a heuristic test: the attribute types its simple name may stand for. */
    private const string CompileItemsReason =
        "The project has a Compile item (or a property it depends on) the adapter cannot evaluate, so the runner may not compile the file that holds this test.";

    private static AmbiguityOut TestHeuristicAmbiguity(TestInfo test) => new()
    {
        Candidates = test.Candidates.Select(CapText).ToList(),
        Reason = test.Reason,
    };

    /**
     * Registers a method declaration: a recognised test method that the runner runs
     * as a test of its own class becomes a Test node (RegisterTestMethod), every other
     * method a Method node (RegisterMember). Whether the runner runs it is decided by
     * the class and method rules of its framework (RunsAsOwnTest); a test of an
     * abstract or generic base is a Method node and runs, as a Test node, in each
     * concrete derived class (RegisterInheritedTests).
     */
    private static void RegisterMethod(
        SourceEntry entry,
        MethodDeclarationSyntax method,
        string ownerQualifiedName,
        NodeRecord ownerRecord,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry)
    {
        if (method.AttributeLists.Count > 0 || method.Modifiers.Any(SyntaxKind.PartialKeyword))
        {
            var symbol = model.GetDeclaredSymbol(method);
            if (symbol is not null && registry.Detections.TryGetValue(symbol, out var detection) && RunsAsOwnTest(symbol, detection, registry))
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
        SymbolRegistry registry)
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
        var info = TestInfoOf(entry, detection, method);
        if (record.Test is null || (record.Test.Resolution != "verified" && info.Resolution == "verified"))
        {
            record.Test = info;
        }

        record.Declarations.Add(method);
        registry[symbol] = record;
        if (symbol.PartialDefinitionPart is { } definition)
        {
            registry[definition] = record;
        }

        WithDeclarationSpan(record, entry, method);
        AddTestContains(assembler, entry, method, ownerRecord, record, detection, info, qualifiedName, ownerQualifiedName);
    }

    /**
     * How certain the test is: `verified` when the attribute type was bound and the
     * test's declaration (attributes, modifiers, the class header around it) does not
     * depend on a conditional-compilation group; otherwise `heuristic` with the reason.
     */
    private static TestInfo TestInfoOf(SourceEntry entry, TestDetection detection, SyntaxNode method)
    {
        if (detection.Resolution != "verified")
        {
            return new TestInfo("heuristic", detection.Candidates, HeuristicTestReason);
        }

        if (entry.CompileUncertain)
        {
            return new TestInfo("heuristic", detection.Candidates, CompileItemsReason);
        }

        return IsDeclarationConfigurationDependent(entry, method)
            ? new TestInfo("heuristic", detection.Candidates, ConditionalCompilationReason)
            : new TestInfo("verified", detection.Candidates, string.Empty);
    }

    /** The CONTAINS edge of a test: its class contains it; its resolution is the test's (see TestInfoOf). */
    private static void AddTestContains(
        GraphAssembler assembler,
        SourceEntry methodEntry,
        SyntaxNode method,
        NodeRecord ownerRecord,
        NodeRecord record,
        TestDetection detection,
        TestInfo info,
        string qualifiedName,
        string ownerQualifiedName)
    {
        var attributeName = CapText(detection.Attribute.Name.ToString().Trim());
        var verified = info.Resolution == "verified";
        var byName = detection.Resolution != "verified";
        var why = byName
            ? $"attribute [{attributeName}] could not be bound, so the method was recognised by the attribute simple name (heuristic)."
            : $"attribute [{attributeName}] was resolved to a {detection.Framework} test attribute type by the Roslyn semantic model, but the test stands in a conditional-compilation region (heuristic).";
        assembler.AddEdge(
            "CONTAINS",
            ownerRecord,
            record,
            info.Resolution,
            SpanEvidence(
                methodEntry,
                method,
                verified ? "semantic-symbol" : "ast-span",
                verified
                    ? $"CONTAINS: test definition '{qualifiedName}' inside the {ownerQualifiedName} declaration; attribute [{attributeName}] was resolved to a {detection.Framework} test attribute type by the Roslyn semantic model (verified)."
                    : $"CONTAINS: test definition '{qualifiedName}' inside the {ownerQualifiedName} declaration; {why}"),
            verified ? null : TestHeuristicAmbiguity(info));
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
                        return new TestDetection(attribute, "verified", KnownTestAttributes[known], new[] { known }, KnownTestAttributeAssembly(attributeClass, known));
                    }

                    continue; // bound to a type that is not a test attribute
                }

                if (heuristic is null &&
                    TestAttributeSimpleNames.TryGetValue(SimpleAttributeName(attribute.Name), out var candidates))
                {
                    var frameworks = candidates.Select(c => KnownTestAttributes[c]).Distinct(StringComparer.Ordinal).ToList();
                    heuristic = new TestDetection(attribute, "heuristic", frameworks.Count == 1 ? frameworks[0] : "unknown", candidates, null);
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

    /** The assembly that declares the known test attribute type `attributeClass` derives from (MSTest 3 and 4 are told apart by it). */
    private static string? KnownTestAttributeAssembly(INamedTypeSymbol attributeClass, string known)
    {
        var current = attributeClass;
        for (var i = 0; current is not null && i < MaxAttributeBaseChain; i += 1, current = current.BaseType)
        {
            if (current.ContainingType is null &&
                current.ContainingNamespace is { IsGlobalNamespace: false } ns &&
                $"{ns.ToDisplayString()}.{current.Name}" == known)
            {
                return current.ContainingAssembly?.Name;
            }
        }

        return null;
    }

    /* ------------------------------------------------------------------ */
    /* Which tests the runner runs                                         */
    /* ------------------------------------------------------------------ */

    /**
     * MSTest 4 renamed the assembly of its framework (`MSTest.TestFramework`;
     * MSTest 3 ships `Microsoft.VisualStudio.TestPlatform.TestFramework`).
     */
    private const string MsTest4FrameworkAssembly = "MSTest.TestFramework";

    private const string MsTestClassAttribute = "Microsoft.VisualStudio.TestTools.UnitTesting.TestClassAttribute";

    /**
     * Phase 0.5, before the declarations are registered: how every attributed method
     * was recognised as a test (one semantic query per attribute, shared by the
     * declaration walk and the inherited-test phase), and the assemblies in which
     * MSTest 4 fails discovery as a whole. The declaration walk descends through
     * namespaces and types only, never into a body.
     */
    private static void CollectTestDetections(SourceEntry entry, SemanticModel model, SymbolRegistry registry)
    {
        if (entry.Tree.GetRoot() is not CompilationUnitSyntax unit)
        {
            return;
        }

        foreach (var node in unit.DescendantNodes(descend => descend is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax or TypeDeclarationSyntax))
        {
            switch (node)
            {
                case MethodDeclarationSyntax method when method.AttributeLists.Count > 0 || method.Modifiers.Any(SyntaxKind.PartialKeyword):
                    if (model.GetDeclaredSymbol(method) is IMethodSymbol symbol && DetectTestMethod(model, method, symbol) is { } detection)
                    {
                        registry.Detections[symbol] = detection;
                        if (detection.Framework == "mstest" &&
                            detection.FrameworkAssembly == MsTest4FrameworkAssembly &&
                            symbol.ContainingType is { } owner &&
                            HasMsTestClassAttribute(owner) &&
                            IsExported(owner) &&
                            !owner.IsAbstract &&
                            !IsValidMsTestMethod(symbol))
                        {
                            NoteFailedMsTestDiscovery(registry, symbol, $"test method {owner.Name}.{symbol.Name} is not a public, non-static, non-generic method returning void or Task");
                        }
                    }

                    break;

                case TypeDeclarationSyntax { AttributeLists.Count: > 0 } type:
                    if (model.GetDeclaredSymbol(type) is INamedTypeSymbol typeSymbol &&
                        HasMsTestClassAttribute(typeSymbol, out var attributeAssembly) &&
                        attributeAssembly == MsTest4FrameworkAssembly)
                    {
                        if (!IsExported(typeSymbol))
                        {
                            NoteFailedMsTestDiscovery(registry, typeSymbol, $"test class {typeSymbol.Name} is not public");
                        }
                        else if (!typeSymbol.IsAbstract && IsGenericOrNestedInGeneric(typeSymbol))
                        {
                            NoteFailedMsTestDiscovery(registry, typeSymbol, $"test class {typeSymbol.Name} is generic");
                        }
                    }

                    break;
            }
        }
    }

    private static void NoteFailedMsTestDiscovery(SymbolRegistry registry, ISymbol member, string description)
    {
        var assembly = member.ContainingAssembly;
        if (assembly is null || !registry.FailedMsTestAssemblies.Add(assembly))
        {
            return;
        }

        registry.FailedMsTestMembers[assembly] = description;
    }

    private static bool IsGenericOrNestedInGeneric(INamedTypeSymbol type)
    {
        for (var current = type; current is not null; current = current.ContainingType)
        {
            if (current.IsGenericType)
            {
                return true;
            }
        }

        return false;
    }

    /** The class (and every class around it) is public: a type the runner can see from outside the assembly. */
    private static bool IsExported(INamedTypeSymbol type)
    {
        for (var current = type; current is not null; current = current.ContainingType)
        {
            if (current.DeclaredAccessibility != Accessibility.Public)
            {
                return false;
            }
        }

        return true;
    }

    private static bool HasMsTestClassAttribute(INamedTypeSymbol type) => HasMsTestClassAttribute(type, out _);

    /** `[TestClass]` or an attribute deriving from it on the class (any part); an attribute that could not be bound counts by its simple name. */
    private static bool HasMsTestClassAttribute(INamedTypeSymbol type, out string? attributeAssembly)
    {
        attributeAssembly = null;
        foreach (var attribute in type.GetAttributes())
        {
            var attributeClass = attribute.AttributeClass;
            if (attributeClass is { TypeKind: not TypeKind.Error })
            {
                for (var current = attributeClass; current is not null; current = current.BaseType)
                {
                    if (current.ContainingType is null &&
                        current.ContainingNamespace is { IsGlobalNamespace: false } ns &&
                        $"{ns.ToDisplayString()}.{current.Name}" == MsTestClassAttribute)
                    {
                        attributeAssembly = current.ContainingAssembly?.Name;
                        return true;
                    }
                }
            }
            else if (attribute.ApplicationSyntaxReference?.GetSyntax() is AttributeSyntax syntax && SimpleAttributeName(syntax.Name) == "TestClass")
            {
                return true;
            }
        }

        return false;
    }

    /** MSTest: a test method is public, an instance method, not generic, and returns void or a task (an async void method is valid, MS-12). */
    private static bool IsValidMsTestMethod(IMethodSymbol method)
    {
        if (method.DeclaredAccessibility != Accessibility.Public || method.IsStatic || method.IsGenericMethod || method.IsAbstract)
        {
            return false;
        }

        if (method.ReturnsVoid)
        {
            return true;
        }

        var returnType = method.ReturnType.OriginalDefinition;
        return returnType.Name is "Task" or "ValueTask" &&
               returnType.ContainingNamespace is { Name: "Tasks", ContainingNamespace: { Name: "Threading", ContainingNamespace: { Name: "System", ContainingNamespace.IsGlobalNamespace: true } } };
    }

    /**
     * The runner runs a test method as a test of the class that declares it. The class
     * rules of each framework (xunit v2/v3: TestFrameworkDiscoverer.IsValidTestClass and
     * the exported types; NUnit 4/5: DefaultSuiteBuilder.CanBuildFrom; MSTest 3/4:
     * TypeValidator.IsValidTestClass), checked by the table's oracle runs:
     * - an abstract class runs nothing itself (its tests run in each concrete derived
     *   class); a generic class runs nothing without type arguments (NUnit needs
     *   [TestFixture(typeof(...))], xUnit and MSTest have no such form);
     * - xUnit runs public classes only (a nested class needs public containers);
     * - MSTest runs a public [TestClass] class only, with public non-static
     *   non-generic test methods; MSTest 4 stops discovery of the whole assembly when
     *   such a class or method is invalid (UTA001, UTA007) and runs no test of it.
     * NUnit and xUnit run non-public test methods (the framework's own discovery code).
     */
    private static bool RunsAsOwnTest(IMethodSymbol method, TestDetection detection, SymbolRegistry registry)
    {
        var type = method.ContainingType;
        if (type is null || method.MethodKind != MethodKind.Ordinary)
        {
            return false;
        }

        if (method.IsGenericMethod && detection.Framework == "nunit")
        {
            // NUnit lists a generic test method under a name with its type arguments (`Name<T>`, `Name<Int32>(1)`);
            // the worker names no Test node for it. xUnit lists it by its plain name.
            return false;
        }

        if (!TestClassRuns(type, detection.Framework))
        {
            return false;
        }

        if (detection.Framework == "mstest")
        {
            if (!IsValidMsTestMethod(method))
            {
                return false;
            }

            if (registry.FailedMsTestAssemblies.Contains(type.ContainingAssembly))
            {
                return false;
            }
        }

        return true;
    }

    private static bool TestClassRuns(INamedTypeSymbol type, string framework)
    {
        if (type.TypeKind != TypeKind.Class || (type.IsAbstract && !type.IsStatic))
        {
            return false;
        }

        for (var current = type; current is not null; current = current.ContainingType)
        {
            if (current.IsGenericType)
            {
                return false;
            }
        }

        return framework switch
        {
            "xunit" => IsExported(type),
            "mstest" => HasMsTestClassAttribute(type) && IsExported(type),
            _ => true,
        };
    }

    /**
     * Phase 1.2, after the declarations: the tests that a concrete class inherits.
     * xUnit, NUnit and MSTest run the public test methods of every base class again
     * as tests of each concrete derived class (a base test method that the derived
     * class overrides runs once, as the override). The Test node is
     * `Derived.Method`, contained by the derived class; the calls in the base
     * method's body are its calls too (NodeRecord.TestAliases). Only bases that are
     * declared in the analysis set are read; a base outside it may declare further
     * tests that are not listed.
     */
    private static void RegisterInheritedTests(
        IReadOnlyList<SourceEntry> entries,
        GraphAssembler assembler,
        SymbolRegistry registry)
    {
        var entryByTree = entries.ToDictionary(e => e.Tree);
        var done = new HashSet<INamedTypeSymbol>(SymbolEqualityComparer.Default);
        foreach (var (typeEntry, type) in registry.Classes)
        {
            if (!done.Add(type) || type.BaseType is null || RegistryLookupPlain(registry, type) is not { } ownerRecord)
            {
                continue;
            }

            var seen = new List<IMethodSymbol>(type.GetMembers().OfType<IMethodSymbol>());
            var guard = 0;
            for (var baseType = type.BaseType; baseType is not null && guard < MaxAttributeBaseChain; baseType = baseType.BaseType, guard += 1)
            {
                var original = baseType.OriginalDefinition;
                if (original.DeclaringSyntaxReferences.Length == 0)
                {
                    break; // declared outside the analysis set
                }

                foreach (var member in original.GetMembers().OfType<IMethodSymbol>())
                {
                    if (!registry.Detections.TryGetValue(member, out var detection) ||
                        member.MethodKind != MethodKind.Ordinary ||
                        member.IsStatic ||
                        member.DeclaredAccessibility != Accessibility.Public ||
                        member.IsAbstract ||
                        (member.IsGenericMethod && detection.Framework == "nunit") ||
                        IsOverriddenBy(seen, member) ||
                        !TestClassRuns(type, detection.Framework) ||
                        (detection.Framework == "mstest" && (!IsValidMsTestMethod(member) || registry.FailedMsTestAssemblies.Contains(type.ContainingAssembly))) ||
                        RegistryLookupPlain(registry, member) is not { } primary)
                    {
                        continue;
                    }

                    AddInheritedTest(entries, entryByTree, typeEntry, type, ownerRecord, member, detection, primary, assembler);
                }

                seen.AddRange(original.GetMembers().OfType<IMethodSymbol>());
            }
        }
    }

    private static bool IsOverriddenBy(IReadOnlyList<IMethodSymbol> moreDerived, IMethodSymbol method)
    {
        foreach (var candidate in moreDerived)
        {
            var guard = 0;
            for (var overridden = candidate.OverriddenMethod; overridden is not null && guard < MaxAttributeBaseChain; overridden = overridden.OverriddenMethod, guard += 1)
            {
                if (SymbolEqualityComparer.Default.Equals(overridden.OriginalDefinition, method))
                {
                    return true;
                }
            }
        }

        return false;
    }

    private static void AddInheritedTest(
        IReadOnlyList<SourceEntry> entries,
        IReadOnlyDictionary<SyntaxTree, SourceEntry> entryByTree,
        SourceEntry typeEntry,
        INamedTypeSymbol type,
        NodeRecord ownerRecord,
        IMethodSymbol method,
        TestDetection detection,
        NodeRecord primary,
        GraphAssembler assembler)
    {
        var reference = method.DeclaringSyntaxReferences.FirstOrDefault();
        if (reference?.GetSyntax() is not MethodDeclarationSyntax syntax || !entryByTree.TryGetValue(reference.SyntaxTree, out var methodEntry))
        {
            return;
        }

        var ownerQualifiedName = ownerRecord.Node.QualifiedName;
        var qualifiedName = MemberQualifiedName(ownerQualifiedName, CapText(method.Name));
        var record = assembler.EnsureNode(
            "Test",
            qualifiedName,
            typeEntry.RelativePath,
            new Dictionary<string, object> { ["framework"] = detection.Framework });

        // The test is as certain as the base method's test and as the derived class's own header (its base list).
        var info = TestInfoOf(methodEntry, detection, syntax);
        if (info.Resolution == "verified" && type.DeclaringSyntaxReferences.Any(r => r.GetSyntax() is { } declaration && entryByTree.TryGetValue(r.SyntaxTree, out var declaringEntry) && IsHeaderConfigurationDependent(declaringEntry, declaration)))
        {
            info = new TestInfo("heuristic", detection.Candidates, ConditionalCompilationReason);
        }

        if (info.Resolution == "verified" && typeEntry.CompileUncertain)
        {
            info = new TestInfo("heuristic", detection.Candidates, CompileItemsReason);
        }

        if (record.Test is null || (record.Test.Resolution != "verified" && info.Resolution == "verified"))
        {
            record.Test = info;
        }

        record.Declarations.Add(syntax);
        if (!primary.TestAliases.Contains(record))
        {
            primary.TestAliases.Add(record);
        }

        AddTestContains(assembler, methodEntry, syntax, ownerRecord, record, detection, info, qualifiedName, ownerQualifiedName);
    }
}
