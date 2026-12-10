using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    private static IEnumerable<AttributeSite> SourceAttributes(ISymbol symbol, ControllerRouteContext context)
    {
        foreach (var reference in symbol.DeclaringSyntaxReferences)
        {
            var node = reference.GetSyntax();
            var lists = node switch
            {
                TypeDeclarationSyntax type => type.AttributeLists,
                MethodDeclarationSyntax method => method.AttributeLists,
                _ => default,
            };
            if (!context.EntryByTree.TryGetValue(node.SyntaxTree, out var entry))
            {
                continue;
            }

            var model = context.ModelFor(entry);
            foreach (var list in lists)
            {
                if (list.Target?.Identifier.ValueText is "return" or "param" or "assembly" or "module")
                {
                    continue;
                }

                foreach (var attribute in list.Attributes)
                {
                    yield return new AttributeSite(attribute, entry, model);
                }
            }
        }
    }

    /**
     * The attribute is the framework attribute `fullName` (or derives from it): by its type when the semantic
     * model resolved it (a same-named user type does not match), by the known-name rule otherwise.
     * `exact`: the type is `fullName` itself, so its constructor argument is the attribute's value.
     */
    private static bool IsMvcAttribute(AttributeSite site, string simpleName, string fullName, out bool semantic, out bool exact)
    {
        var type = (site.Model.GetSymbolInfo(site.Node).Symbol as IMethodSymbol)?.ContainingType;
        (semantic, exact) = (true, false);
        if (type is not null && type.TypeKind != TypeKind.Error)
        {
            for (var current = type; current is not null; current = current.BaseType)
            {
                if (current.OriginalDefinition.ToDisplayString() == fullName)
                {
                    exact = ReferenceEquals(current, type);
                    return true;
                }
            }

            return false;
        }

        (semantic, exact) = (false, true);
        return TrimAttributeSuffix(AttributeSimpleName(site.Node.Name)) == simpleName;
    }

    private static AttributeSite? FindMvcAttribute(
        IEnumerable<AttributeSite> sites, string simpleName, string fullName, RouteBasis basis, out bool exact)
    {
        exact = false;
        foreach (var site in sites)
        {
            if (IsMvcAttribute(site, simpleName, fullName, out var semantic, out exact))
            {
                if (!semantic)
                {
                    basis.HeuristicNames.Add(simpleName);
                }

                return site;
            }
        }

        return null;
    }

    private static string? ConstantStringArgument(AttributeSite site)
    {
        var first = site.Node.ArgumentList?.Arguments.FirstOrDefault(a => a.NameEquals is null);
        if (first is null)
        {
            return null;
        }

        var value = site.Model.GetConstantValue(first.Expression);
        return value.HasValue ? value.Value as string : null;
    }
}
