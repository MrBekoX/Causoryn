using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* ASP.NET Core attribute routing: templates, selectors, attributes    */
    /* Source: dotnet/aspnetcore v10.0.15 Mvc.Core ApplicationModels       */
    /*   AttributeRouteModel.cs (CombineTemplates, ReplaceTokens),         */
    /*   DefaultApplicationModelProvider.cs (CreateSelectors),             */
    /*   ActionAttributeRouteModel.cs (FlattenSelectors).                  */
    /* ------------------------------------------------------------------ */

    private enum RouteAttrKind { Route, HttpMethod, AcceptVerbs, Unknown }

    /**
     * One attribute that is an `IRouteTemplateProvider` (RouteAttribute, the Http verb attributes,
     * AcceptVerbs) or may be one (a derived or user-defined attribute: Unknown, its template is not readable).
     * `Silent`: no template, no Order, no Name (such an attribute only adds an HTTP method).
     */
    private sealed record RouteAttr(
        AttributeSyntax Node,
        SourceEntry Entry,
        string SimpleName,
        RouteAttrKind Kind,
        bool Semantic,
        string? Template,
        bool Silent,
        IReadOnlyList<string> Verbs)
    {
        public bool IsHttp => Kind is RouteAttrKind.HttpMethod or RouteAttrKind.AcceptVerbs;
    }

    private sealed record RouteSelector(RouteAttr? Route, IReadOnlyList<string> Verbs);

    private const string RouteTemplateProviderInterface = "Microsoft.AspNetCore.Mvc.Routing.IRouteTemplateProvider";

    private static readonly Dictionary<string, (RouteAttrKind Kind, string? Verb)> KnownRouteAttributeTypes = BuildKnownRouteTypes();

    private static Dictionary<string, (RouteAttrKind, string?)> BuildKnownRouteTypes()
    {
        var map = new Dictionary<string, (RouteAttrKind, string?)>(StringComparer.Ordinal)
        {
            [$"{AspNetMvcNamespace}.RouteAttribute"] = (RouteAttrKind.Route, null),
            [$"{AspNetMvcNamespace}.AcceptVerbsAttribute"] = (RouteAttrKind.AcceptVerbs, null),
        };
        foreach (var name in new[] { "Get", "Post", "Put", "Patch", "Delete", "Head", "Options" })
        {
            map[$"{AspNetMvcNamespace}.Http{name}Attribute"] = (RouteAttrKind.HttpMethod, name.ToUpperInvariant());
        }

        return map;
    }

    /** A type is, or derives from, one of the known route attributes (so its template is not the constructor's). */
    private static bool DerivesFromRouteAttribute(INamedTypeSymbol type)
    {
        for (var current = type.BaseType; current is not null; current = current.BaseType)
        {
            var display = current.OriginalDefinition.ToDisplayString();
            if (KnownRouteAttributeTypes.ContainsKey(display) || display == $"{AspNetMvcNamespace}.Routing.HttpMethodAttribute")
            {
                return true;
            }
        }

        return false;
    }

    private static string TrimAttributeSuffix(string name) =>
        name.EndsWith("Attribute", StringComparison.Ordinal) && name.Length > "Attribute".Length
            ? name.Substring(0, name.Length - "Attribute".Length)
            : name;

    /**
     * Classifies one attribute: null when it is not a route template provider. A resolved attribute is matched
     * by its type (user-defined look-alikes are ignored); an unresolved one by the known-name rule (`Semantic`
     * false, so every fact built on it is at most heuristic).
     */
    private static RouteAttr? ClassifyRouteAttribute(AttributeSyntax node, SourceEntry entry, SemanticModel model)
    {
        var simple = TrimAttributeSuffix(AttributeSimpleName(node.Name));
        var info = model.GetSymbolInfo(node);
        var type = (info.Symbol as IMethodSymbol)?.ContainingType;
        RouteAttrKind kind;
        string? fixedVerb = null;
        bool semantic;
        if (type is not null && type.TypeKind != TypeKind.Error)
        {
            semantic = true;
            if (KnownRouteAttributeTypes.TryGetValue(type.OriginalDefinition.ToDisplayString(), out var known))
            {
                (kind, fixedVerb) = known;
            }
            else if (DerivesFromRouteAttribute(type) || type.AllInterfaces.Any(i => i.ToDisplayString() == RouteTemplateProviderInterface))
            {
                kind = RouteAttrKind.Unknown;
            }
            else
            {
                return null;
            }
        }
        else if (simple == "Route")
        {
            (kind, semantic) = (RouteAttrKind.Route, false);
        }
        else if (simple == "AcceptVerbs")
        {
            (kind, semantic) = (RouteAttrKind.AcceptVerbs, false);
        }
        else if (VerbAttributeNames.TryGetValue(simple, out var nameVerb))
        {
            (kind, semantic, fixedVerb) = (RouteAttrKind.HttpMethod, false, nameVerb);
        }
        else
        {
            return null;
        }

        string? template = null;
        var hasNamed = false;
        var readable = true;
        var verbs = new List<string>();
        if (fixedVerb is not null)
        {
            verbs.Add(fixedVerb);
        }

        var arguments = node.ArgumentList?.Arguments ?? default;
        foreach (var argument in arguments)
        {
            var property = argument.NameEquals?.Name.Identifier.ValueText;
            if (property is "Name" or "Order")
            {
                hasNamed = true;
                continue;
            }

            var isTemplateArgument =
                (property == "Route" && kind == RouteAttrKind.AcceptVerbs) ||
                (property is null && kind != RouteAttrKind.AcceptVerbs && (argument.NameColon is null || argument.NameColon.Name.Identifier.ValueText == "template"));
            if (isTemplateArgument)
            {
                var value = model.GetConstantValue(argument.Expression);
                if (value.HasValue && (value.Value is null or string))
                {
                    template = (string?)value.Value;
                }
                else
                {
                    readable = false;
                }
            }
            else if (property is null && kind == RouteAttrKind.AcceptVerbs)
            {
                readable &= ReadConstantStrings(model, argument.Expression, verbs);
            }
        }

        if (kind == RouteAttrKind.AcceptVerbs)
        {
            verbs = verbs.Select(v => v.ToUpperInvariant()).Distinct(StringComparer.Ordinal).ToList();
        }

        if (!readable)
        {
            kind = RouteAttrKind.Unknown;
        }

        var silent = kind != RouteAttrKind.Unknown && template is null && !hasNamed;
        return new RouteAttr(node, entry, simple, kind, semantic, template, silent, verbs);
    }

    /** Constant strings of an expression: one string, or the elements of an array / collection expression. */
    private static bool ReadConstantStrings(SemanticModel model, ExpressionSyntax expression, List<string> output)
    {
        IEnumerable<ExpressionSyntax>? elements = expression switch
        {
            ImplicitArrayCreationExpressionSyntax implicitArray => implicitArray.Initializer.Expressions,
            ArrayCreationExpressionSyntax arrayCreation => arrayCreation.Initializer?.Expressions,
            CollectionExpressionSyntax collection => collection.Elements.OfType<ExpressionElementSyntax>().Select(e => e.Expression),
            _ => null,
        };
        var ok = true;
        foreach (var element in elements ?? [expression])
        {
            var value = model.GetConstantValue(element);
            if (value.HasValue && value.Value is string text)
            {
                output.Add(text);
            }
            else
            {
                ok = false;
            }
        }

        return ok;
    }

    /**
     * `DefaultApplicationModelProvider.CreateSelectors`: one selector per attribute that defines a route
     * (template, Order or Name), plus one for the attributes that only add an HTTP method. A silent verb
     * attribute rides along with a route attribute that is not itself an HTTP method provider.
     */
    private static List<RouteSelector> CreateSelectors(IReadOnlyList<RouteAttr> attributes)
    {
        var providers = attributes.Where(a => !a.Silent).ToList();
        var createSilentSelector = attributes.Any(a => a.Silent) && providers.All(p => p.IsHttp);
        var selectors = new List<RouteSelector>();
        if (providers.Count == 0 && !createSilentSelector)
        {
            selectors.Add(new RouteSelector(null, []));
            return selectors;
        }

        foreach (var provider in providers)
        {
            var included = attributes.Where(a =>
                ReferenceEquals(a, provider) || (!providers.Contains(a) && !(provider.IsHttp && a.IsHttp)));
            selectors.Add(new RouteSelector(provider, VerbsOf(included)));
        }

        if (createSilentSelector)
        {
            selectors.Add(new RouteSelector(null, VerbsOf(attributes.Where(a => !providers.Contains(a)))));
        }

        return selectors;
    }

    private static IReadOnlyList<string> VerbsOf(IEnumerable<RouteAttr> attributes) =>
        attributes.SelectMany(a => a.Verbs).Distinct(StringComparer.OrdinalIgnoreCase).Select(v => v.ToUpperInvariant()).ToList();

    /* ----- AttributeRouteModel.CombineAttributeRouteModel / CombineTemplates ----- */

    private static bool IsOverridePattern(string? template) =>
        template is not null && (template.StartsWith("~/", StringComparison.Ordinal) || template.StartsWith('/'));

    /**
     * `CombineAttributeRouteModel(left, right)` over the templates: `left` is null when there is no controller
     * route; an override (`/x`, `~/x`) right template ignores the left one. Null: the action is not attribute routed.
     */
    private static string? CombineRouteTemplates(string? left, string? right)
    {
        if (IsOverridePattern(right))
        {
            left = null;
        }

        string? combined;
        if (left is null && right is null)
        {
            combined = null;
        }
        else if (right is null)
        {
            combined = left;
        }
        else if (left is null or "" or "~/" or "/" || IsOverridePattern(right))
        {
            combined = right;
        }
        else
        {
            combined = left.EndsWith('/') ? left + right : left + "/" + right;
        }

        return CleanTemplate(combined);
    }

    private static string? CleanTemplate(string? result)
    {
        if (result is null || result == "//")
        {
            return result;
        }

        var start = result.StartsWith('/') ? 1 : result.StartsWith("~/", StringComparison.Ordinal) ? 2 : 0;
        if (start == result.Length)
        {
            return string.Empty;
        }

        var length = result.Length - start;
        if (result.EndsWith('/'))
        {
            length--;
        }

        return result.Substring(start, length);
    }

    /**
     * `AttributeRouteModel.ReplaceTokens`: `[name]` becomes the route value, `[[` and `]]` are escapes.
     * Null when the template is malformed or a token has no value (the framework throws at startup then,
     * so the application registers no endpoint for it).
     */
    private static string? ReplaceRouteTokens(string template, Func<string, string?> lookup)
    {
        var builder = new StringBuilder();
        var i = 0;
        while (i < template.Length)
        {
            var c = template[i];
            if (c == ']')
            {
                if (i + 1 < template.Length && template[i + 1] == ']')
                {
                    builder.Append(']');
                    i += 2;
                    continue;
                }

                return null;
            }

            if (c != '[')
            {
                builder.Append(c);
                i++;
                continue;
            }

            if (i + 1 < template.Length && template[i + 1] == '[')
            {
                builder.Append('[');
                i += 2;
                continue;
            }

            var token = new StringBuilder();
            var j = i + 1;
            var closed = false;
            while (j < template.Length)
            {
                var d = template[j];
                if (d == '[' && j + 1 < template.Length && template[j + 1] == '[')
                {
                    token.Append('[');
                    j += 2;
                }
                else if (d == '[')
                {
                    return null;
                }
                else if (d == ']' && j + 1 < template.Length && template[j + 1] == ']')
                {
                    token.Append(']');
                    j += 2;
                }
                else if (d == ']')
                {
                    closed = true;
                    break;
                }
                else
                {
                    token.Append(d);
                    j++;
                }
            }

            var value = closed ? lookup(token.ToString()) : null;
            if (value is null)
            {
                return null;
            }

            builder.Append(value);
            i = j + 1;
        }

        return builder.ToString();
    }
}
