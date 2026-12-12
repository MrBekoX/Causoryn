using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* MSTest DiscoverInternals (CS-02) & test-type/project tracking (R-08) */
    /* ------------------------------------------------------------------ */

    private const string MsTestDiscoverInternalsAttribute =
        "Microsoft.VisualStudio.TestTools.UnitTesting.DiscoverInternalsAttribute";

    private const string NUnitTestFixtureAttribute = "NUnit.Framework.TestFixtureAttribute";

    /**
     * True when `assembly` carries `[assembly: DiscoverInternals]` (MSTest's
     * `Microsoft.VisualStudio.TestTools.UnitTesting.DiscoverInternalsAttribute`).
     * Cached per assembly symbol in `registry.DiscoverInternalsByAssembly`.
     */
    private static bool HasMsTestDiscoverInternals(IAssemblySymbol? assembly, SymbolRegistry registry)
    {
        if (assembly is null)
        {
            return false;
        }

        if (registry.DiscoverInternalsByAssembly.TryGetValue(assembly, out var cached))
        {
            return cached;
        }

        var found = false;
        foreach (var attribute in assembly.GetAttributes())
        {
            var attributeClass = attribute.AttributeClass;
            if (attributeClass is { TypeKind: not TypeKind.Error })
            {
                var current = attributeClass;
                for (var i = 0; current is not null && i < MaxAttributeBaseChain; i += 1, current = current.BaseType)
                {
                    if (current.ContainingType is null &&
                        current.ContainingNamespace is { IsGlobalNamespace: false } ns &&
                        $"{ns.ToDisplayString()}.{current.Name}" == MsTestDiscoverInternalsAttribute)
                    {
                        found = true;
                        break;
                    }
                }
            }
            else if (attribute.ApplicationSyntaxReference?.GetSyntax() is AttributeSyntax syntax &&
                     SimpleAttributeName(syntax.Name) == "DiscoverInternals")
            {
                found = true;
            }

            if (found)
            {
                break;
            }
        }

        registry.DiscoverInternalsByAssembly[assembly] = found;
        return found;
    }

    /**
     * MSTest class visibility: every enclosing type must be `public`, or (when
     * `[assembly: DiscoverInternals]` is present on the assembly) `public`,
     * `internal`, or `protected internal`.
     */
    private static bool IsMsTestClassVisible(INamedTypeSymbol type, bool discoverInternals)
    {
        if (!discoverInternals)
        {
            return IsExported(type);
        }

        for (var current = type; current is not null; current = current.ContainingType)
        {
            if (current.DeclaredAccessibility is not (Accessibility.Public or Accessibility.Internal or Accessibility.ProtectedOrInternal))
            {
                return false;
            }
        }

        return true;
    }

    private static bool IsMsTestMethodAccessible(IMethodSymbol method, bool discoverInternals) =>
        discoverInternals
            ? method.DeclaredAccessibility is Accessibility.Public or Accessibility.Internal or Accessibility.ProtectedOrInternal
            : method.DeclaredAccessibility == Accessibility.Public;

    private static bool HasNUnitTestFixtureAttribute(INamedTypeSymbol type)
    {
        foreach (var attribute in type.GetAttributes())
        {
            var attributeClass = attribute.AttributeClass;
            if (attributeClass is { TypeKind: not TypeKind.Error })
            {
                var current = attributeClass;
                for (var i = 0; current is not null && i < MaxAttributeBaseChain; i += 1, current = current.BaseType)
                {
                    if (current.ContainingType is null &&
                        current.ContainingNamespace is { IsGlobalNamespace: false } ns &&
                        $"{ns.ToDisplayString()}.{current.Name}" == NUnitTestFixtureAttribute)
                    {
                        return true;
                    }
                }
            }
            else if (attribute.ApplicationSyntaxReference?.GetSyntax() is AttributeSyntax syntax &&
                     SimpleAttributeName(syntax.Name) == "TestFixture")
            {
                return true;
            }
        }

        return false;
    }

    /**
     * Records a test-bearing type so routes inside that test class are excluded.
     * Does NOT promote the enclosing `.csproj` into `TestProjectPaths`: whole-project
     * test classification comes exclusively from `.csproj` `isTestProject: true` so
     * an explicit `<IsTestProject>false</IsTestProject>` web project containing a
     * stray or unbound `[Test]` attribute keeps its production routes.
     */
    private static void RecordTestType(INamedTypeSymbol? type, SymbolRegistry registry)
    {
        if (type is not null)
        {
            registry.TestTypes.Add(type.OriginalDefinition);
        }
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
}
