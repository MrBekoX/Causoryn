using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* ASP.NET Core L3 rotaları: Minimal API (Faz 2a) + Controller (Faz 3) */
    /* ------------------------------------------------------------------ */

    /** Minimal API endpoint kayıt metot adları (bilinen kural kapısı). */
    private static readonly HashSet<string> MinimalApiMapNames = new(StringComparer.Ordinal)
    {
        "MapGet", "MapPost", "MapPut", "MapDelete", "MapPatch",
    };

    /** HTTP fiil öznitelik adı → fiil (bilinen kural tablosu). */
    private static readonly Dictionary<string, string> VerbAttributeNames =
        new(StringComparer.OrdinalIgnoreCase)
        {
            ["HttpGet"] = "GET",
            ["HttpPost"] = "POST",
            ["HttpPut"] = "PUT",
            ["HttpPatch"] = "PATCH",
            ["HttpDelete"] = "DELETE",
            ["HttpHead"] = "HEAD",
            ["HttpOptions"] = "OPTIONS",
        };

    private const string AspNetMvcNamespace = "Microsoft.AspNetCore.Mvc";
    private const string EndpointRouteBuilderExtensions = "Microsoft.AspNetCore.Builder.EndpointRouteBuilderExtensions";

    private sealed record AttributeMatch(AttributeSyntax Node, string SimpleName, bool Semantic, string? Template, string? Verb);

    /* ------------------------------------------------------------------ */
    /* Faz 2a: minimal API rotaları                                        */
    /* ------------------------------------------------------------------ */

    private static void TryMinimalApiRoute(CallContext context, InvocationExpressionSyntax invocation, NodeRecord? caller)
    {
        var name = invocation.Expression switch
        {
            MemberAccessExpressionSyntax memberAccess => memberAccess.Name.Identifier.ValueText,
            IdentifierNameSyntax identifier => identifier.Identifier.ValueText,
            GenericNameSyntax generic => generic.Identifier.ValueText,
            _ => null,
        };

        var isMethods = name == "MapMethods";
        if (name is null || (!isMethods && !MinimalApiMapNames.Contains(name)))
        {
            return;
        }

        var assembler = context.Assembler;
        var info = context.Model.GetSymbolInfo(invocation.Expression);
        // MapGet/MapPost aile birçok overload taşır; semantik kapı, çözülen
        // veya aday sembollerin içerici tipini denetler (probe kanıtı:
        // method-group argümanı Symbol=null + candidate döner).
        var mapSymbols = info.Symbol is null
            ? info.CandidateSymbols
            : [info.Symbol];
        var semanticBasis = mapSymbols
            .OfType<IMethodSymbol>()
            .Any(methodSymbol => methodSymbol.ContainingType.ToDisplayString() == EndpointRouteBuilderExtensions);

        var arguments = invocation.ArgumentList.Arguments;
        if (arguments.Count == 0)
        {
            return;
        }

        var pathValue = context.Model.GetConstantValue(arguments[0].Expression);
        if (!pathValue.HasValue || pathValue.Value is not string rawPath)
        {
            assembler.AddWarning(
                $"Minimal API route not modeled: {context.Entry.RelativePath} '{name}(...)' — the route pattern is not a constant string");
            return;
        }

        var path = CapText(rawPath);
        List<string> verbs;
        if (isMethods)
        {
            verbs = arguments.Count > 1 ? ParseVerbsArgument(context, arguments[1].Expression) : new List<string>();
            if (verbs.Count == 0)
            {
                assembler.AddWarning(
                    $"Minimal API route not modeled: {context.Entry.RelativePath} 'MapMethods(...)' — the HTTP verbs are not a constant string array");
                return;
            }
        }
        else
        {
            verbs = new List<string> { name.Substring(3).ToUpperInvariant() };
        }

        foreach (var verb in verbs)
        {
            var endpoint = assembler.EnsureNode(
                "Endpoint",
                CapText($"{verb} {path}"),
                context.Entry.RelativePath,
                new Dictionary<string, object> { ["method"] = verb, ["path"] = path });

            var handlerRecord = ResolveHandler(context, arguments);
            if (handlerRecord is null)
            {
                continue; // endpoint node korunur, uydurma kenar üretilmez
            }

            var basisText = semanticBasis
                ? "EndpointRouteBuilderExtensions extension method verified by the semantic model"
                : "known-name rule (the semantic model did not resolve the extension method)";
            var resolution = semanticBasis ? "verified" : "heuristic";
            AmbiguityOut? ambiguity = semanticBasis
                ? null
                : new AmbiguityOut
                {
                    Candidates = new List<string> { name },
                    Reason = "Minimal API registration method recognized by the name rule; Microsoft.AspNetCore.Builder semantics could not be resolved.",
                };

            assembler.AddEdge("ROUTES_TO", endpoint, handlerRecord, resolution,
                SpanEvidence(context.Entry, invocation, "route-attribute",
                    $"ROUTES_TO: minimal API registration '{verb} {path}' ({basisText}) was resolved to handler {handlerRecord.Node.QualifiedName}."),
                ambiguity);
        }
    }

    private static List<string> ParseVerbsArgument(CallContext context, ExpressionSyntax expression)
    {
        IEnumerable<ExpressionSyntax>? initializers = expression switch
        {
            ImplicitArrayCreationExpressionSyntax implicitArray => implicitArray.Initializer?.Expressions,
            ArrayCreationExpressionSyntax arrayCreation => arrayCreation.Initializer?.Expressions,
            CollectionExpressionSyntax collection => collection.Elements
                .OfType<ExpressionElementSyntax>()
                .Select(element => element.Expression),
            _ => null,
        };

        var verbs = new List<string>();
        if (initializers is null)
        {
            return verbs;
        }

        foreach (var initializer in initializers)
        {
            var value = context.Model.GetConstantValue(initializer);
            if (value.HasValue && value.Value is string verb)
            {
                verbs.Add(CapText(verb.ToUpperInvariant()));
            }
        }

        return verbs;
    }

    private static NodeRecord? ResolveHandler(CallContext context, SeparatedSyntaxList<ArgumentSyntax> arguments)
    {
        foreach (var argument in arguments.Skip(1))
        {
            var expression = argument.Expression;
            if (expression is AnonymousFunctionExpressionSyntax)
            {
                context.Assembler.AddWarning(
                    $"Route handler not modeled: {context.Entry.RelativePath} minimal API registration — inline/anonymous handlers are listed under unsupportedConstructs");
                return null;
            }

            if (expression is not (IdentifierNameSyntax or MemberAccessExpressionSyntax))
            {
                continue;
            }

            var info = context.Model.GetSymbolInfo(expression);
            var symbol = info.Symbol
                ?? (info.CandidateSymbols.Length == 1 ? info.CandidateSymbols[0] : null);
            if (symbol is null)
            {
                // Çok adaylı method-group: analiz setindeki aday tercih edilir
                // (ör. top-level local function, tek adayda olduğu gibi).
                foreach (var candidate in info.CandidateSymbols)
                {
                    var candidateRecord = ResolveTargetRecord(context, candidate);
                    if (candidateRecord is not null)
                    {
                        return candidateRecord;
                    }
                }

                context.Assembler.AddWarning(
                    $"ROUTES_TO unresolved: {context.Entry.RelativePath} minimal API handler symbol not found ('{CapText(expression.ToString())}')");
                return null;
            }

            var record = ResolveTargetRecord(context, symbol);
            if (record is null)
            {
                // Handler analiz seti dışında: açık external node (TS adapter kuralı).
                return context.Assembler.EnsureExternal(ExternalQualifiedName(symbol));
            }

            return record;
        }

        return null;
    }

    /* ------------------------------------------------------------------ */
    /* Faz 3: controller öznitelik rotaları                                */
    /* ------------------------------------------------------------------ */

    private static void ExtractControllerRoutes(
        SourceEntry entry,
        ControllerInfo controller,
        SemanticModel model,
        GraphAssembler assembler,
        Dictionary<ISymbol, NodeRecord> registry)
    {
        var declaration = controller.Declaration;
        var classSymbol = model.GetDeclaredSymbol(declaration);
        if (!IsController(classSymbol, controller.QualifiedName))
        {
            return;
        }

        var classRoute = FindAttribute(declaration.AttributeLists, model,
            semanticDisplay: $"{AspNetMvcNamespace}.RouteAttribute",
            simpleNames: new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "Route", "RouteAttribute" });

        if (classRoute is null || classRoute.Template is null)
        {
            assembler.AddWarning(
                $"Controller route not modeled: {controller.QualifiedName} — no [Route] attribute; a convention routing template cannot be determined statically (unsupportedConstructs: convention-routing-templates)");
            return;
        }

        var controllerName = declaration.Identifier.ValueText;
        foreach (var method in declaration.Members.OfType<MethodDeclarationSyntax>())
        {
            foreach (var verbAttribute in FindVerbAttributes(method.AttributeLists, model))
            {
                var methodRoute = FindAttribute(method.AttributeLists, model,
                    semanticDisplay: $"{AspNetMvcNamespace}.RouteAttribute",
                    simpleNames: new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "Route", "RouteAttribute" });

                var template = CapText(ComposeTemplate(
                    classRoute.Template,
                    methodRoute?.Template ?? verbAttribute.Template ?? string.Empty,
                    controllerName,
                    method.Identifier.ValueText));

                var verb = verbAttribute.Verb ?? string.Empty;
                var endpoint = assembler.EnsureNode(
                    "Endpoint",
                    CapText($"{verb} {template}"),
                    entry.RelativePath,
                    new Dictionary<string, object> { ["method"] = verb, ["path"] = template });

                var actionSymbol = model.GetDeclaredSymbol(method);
                var actionRecord = actionSymbol is null ? null : RegistryLookupPlain(registry, actionSymbol);
                if (actionRecord is null)
                {
                    assembler.AddWarning(
                        $"ROUTES_TO unresolved: {MemberQualifiedName(controller.QualifiedName, method.Identifier.ValueText)} action is not in the symbol registry");
                    continue;
                }

                var allSemantic = classRoute.Semantic && verbAttribute.Semantic && (methodRoute is null || methodRoute.Semantic);
                var resolution = allSemantic ? "verified" : "heuristic";
                AmbiguityOut? ambiguity = null;
                if (!allSemantic)
                {
                    var unresolvedNames = new List<string>();
                    if (!classRoute.Semantic)
                    {
                        unresolvedNames.Add(classRoute.SimpleName);
                    }

                    if (!verbAttribute.Semantic)
                    {
                        unresolvedNames.Add(verbAttribute.SimpleName);
                    }

                    if (methodRoute is { Semantic: false })
                    {
                        unresolvedNames.Add(methodRoute.SimpleName);
                    }

                    ambiguity = new AmbiguityOut
                    {
                        Candidates = unresolvedNames,
                        Reason = "ASP.NET Core attribute types could not be resolved to the Microsoft.AspNetCore.Mvc namespace by the semantic model; the known-name rule was applied (heuristic).",
                    };
                }

                var basisText = allSemantic
                    ? "attribute types resolved to the Microsoft.AspNetCore.Mvc namespace by the semantic model"
                    : "known-name rule (the semantic model did not resolve the attribute type)";

                assembler.AddEdge("ROUTES_TO", endpoint, actionRecord, resolution,
                    SpanEvidence(entry, verbAttribute.Node, "route-attribute",
                        $"ROUTES_TO: controller route registration '{verbAttribute.Verb} {template}' ({basisText}) was resolved to action {actionRecord.Node.QualifiedName}."),
                    ambiguity);
            }
        }
    }

    private static bool IsController(INamedTypeSymbol? classSymbol, string qualifiedName)
    {
        if (qualifiedName.EndsWith("Controller", StringComparison.Ordinal))
        {
            return true;
        }

        var baseType = classSymbol?.BaseType;
        while (baseType is not null)
        {
            var display = baseType.OriginalDefinition.ToDisplayString();
            if (display is "Microsoft.AspNetCore.Mvc.ControllerBase" or "Microsoft.AspNetCore.Mvc.Controller")
            {
                return true;
            }

            baseType = baseType.BaseType;
        }

        return false;
    }

    private static List<AttributeMatch> FindVerbAttributes(SyntaxList<AttributeListSyntax> attributeLists, SemanticModel model)
    {
        var matches = new List<AttributeMatch>();
        foreach (var attribute in attributeLists.SelectMany(list => list.Attributes))
        {
            var simpleName = AttributeSimpleName(attribute.Name);
            if (!VerbAttributeNames.TryGetValue(simpleName, out var verb))
            {
                continue;
            }

            var semantic = IsAspNetMvcAttribute(attribute, model, $"{AspNetMvcNamespace}.{simpleName}Attribute");
            var template = FirstPositionalConstantString(attribute, model);
            matches.Add(new AttributeMatch(attribute, simpleName, semantic, template, verb));
        }

        return matches;
    }

    private static AttributeMatch? FindAttribute(
        SyntaxList<AttributeListSyntax> attributeLists,
        SemanticModel model,
        string semanticDisplay,
        HashSet<string> simpleNames)
    {
        foreach (var attribute in attributeLists.SelectMany(list => list.Attributes))
        {
            var simpleName = AttributeSimpleName(attribute.Name);
            if (!simpleNames.Contains(simpleName))
            {
                continue;
            }

            var semantic = IsAspNetMvcAttribute(attribute, model, semanticDisplay);
            var template = FirstPositionalConstantString(attribute, model);
            return new AttributeMatch(attribute, simpleName, semantic, template, null);
        }

        return null;
    }

    private static string AttributeSimpleName(NameSyntax name) => name switch
    {
        SimpleNameSyntax simple => simple.Identifier.ValueText,
        QualifiedNameSyntax qualified => qualified.Right.Identifier.ValueText,
        AliasQualifiedNameSyntax alias => alias.Name.Identifier.ValueText,
        _ => name.ToString(),
    };

    private static bool IsAspNetMvcAttribute(AttributeSyntax attribute, SemanticModel model, string expectedDisplay)
    {
        var info = model.GetSymbolInfo(attribute);
        return info.Symbol is IMethodSymbol ctor &&
               ctor.ContainingType.OriginalDefinition.ToDisplayString() == expectedDisplay;
    }

    private static string? FirstPositionalConstantString(AttributeSyntax attribute, SemanticModel model)
    {
        var first = attribute.ArgumentList?.Arguments
            .FirstOrDefault(a => a.NameEquals is null && a.NameColon is null);
        if (first is null)
        {
            return null;
        }

        var value = model.GetConstantValue(first.Expression);
        return value.HasValue && value.Value is string text ? text : null;
    }

    private static string ComposeTemplate(string classTemplate, string methodTemplate, string controllerName, string actionName)
    {
        // ASP.NET kuralı: '~/...' metot kalıbı sınıf kalıbını EZER.
        if (methodTemplate.StartsWith("~/", StringComparison.Ordinal))
        {
            return NormalizeTemplate(methodTemplate.Substring(2), controllerName, actionName);
        }

        var parts = new[] { classTemplate.Trim('/'), methodTemplate.Trim('/') }
            .Where(p => p.Length > 0);
        return NormalizeTemplate(string.Join("/", parts), controllerName, actionName);
    }

    private static string NormalizeTemplate(string template, string controllerName, string actionName)
    {
        var controllerBaseName = controllerName.EndsWith("Controller", StringComparison.Ordinal)
            ? controllerName.Substring(0, controllerName.Length - "Controller".Length)
            : controllerName;

        var replaced = template
            .Replace("[controller]", controllerBaseName, StringComparison.OrdinalIgnoreCase)
            .Replace("[action]", actionName, StringComparison.OrdinalIgnoreCase);

        // "[area]" bu dilimde çözülemez — olduğu gibi kalır (PROTOCOL.md belgeli).
        var collapsed = Regex.Replace(replaced, "/{2,}", "/").Trim('/');
        return "/" + collapsed;
    }
}
