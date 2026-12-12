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

    /** Minimal API registration methods: name -> the HTTP verb ("*": any verb). */
    private static readonly Dictionary<string, string> MinimalApiVerbs = new(StringComparer.Ordinal)
    {
        ["MapGet"] = "GET",
        ["MapPost"] = "POST",
        ["MapPut"] = "PUT",
        ["MapDelete"] = "DELETE",
        ["MapPatch"] = "PATCH",
        ["MapMethods"] = string.Empty,
        ["Map"] = "*",
        ["MapFallback"] = "*",
        ["MapHealthChecks"] = "*",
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
    private const string HealthCheckExtensions = "Microsoft.AspNetCore.Builder.HealthCheckEndpointRouteBuilderExtensions";
    private const string FallbackDefaultPattern = "{*path:nonfile}";

    /* ------------------------------------------------------------------ */
    /* Faz 2a: minimal API rotaları (kayıt burada, kenarlar RouteGroups'ta) */
    /* ------------------------------------------------------------------ */

    /**
     * Records one `MapGet` / `MapPost` / ... registration. The endpoint is emitted after every call is visited
     * (FinishMinimalApiRoutes), when the `MapGroup` prefix of its receiver is known. A `MapGet` that Roslyn
     * binds to anything but ASP.NET Core's own extension method (a look-alike of the project) is no route.
     */
    private static void TryMinimalApiRoute(CallContext context, InvocationExpressionSyntax invocation, NodeRecord? caller)
    {
        if (IsTestRouteContext(context, invocation, caller))
        {
            return;
        }

        CollectGroupCallSite(context, invocation);

        var name = invocation.Expression switch
        {
            MemberAccessExpressionSyntax memberAccess => memberAccess.Name.Identifier.ValueText,
            IdentifierNameSyntax identifier => identifier.Identifier.ValueText,
            GenericNameSyntax generic => generic.Identifier.ValueText,
            _ => null,
        };

        if (name is not null && ControllerMapNames.Contains(name))
        {
            TryControllerMap(context, invocation, name);
            return;
        }

        if (name is null || !MinimalApiVerbs.TryGetValue(name, out var fixedVerb))
        {
            return;
        }

        var assembler = context.Assembler;
        var info = context.Model.GetSymbolInfo(invocation.Expression);
        // MapGet/MapPost aile birçok overload taşır; semantik kapı, çözülen
        // veya aday sembollerin içerici tipini denetler (probe kanıtı:
        // method-group argümanı Symbol=null + candidate döner).
        var mapMethods = (info.Symbol is null ? info.CandidateSymbols : [info.Symbol]).OfType<IMethodSymbol>().ToList();
        var expectedType = name == "MapHealthChecks" ? HealthCheckExtensions : EndpointRouteBuilderExtensions;
        var semanticBasis = mapMethods.Any(method => method.ContainingType.ToDisplayString() == expectedType);
        if (mapMethods.Count > 0 && !semanticBasis)
        {
            return; // resolved to another method of the same name: the framework registers no endpoint
        }

        var arguments = invocation.ArgumentList.Arguments;
        var isFallbackWithoutPattern = name == "MapFallback" && arguments.Count == 1;
        if (arguments.Count == 0 && !isFallbackWithoutPattern)
        {
            return;
        }

        string rawPath;
        if (isFallbackWithoutPattern)
        {
            rawPath = FallbackDefaultPattern;
        }
        else
        {
            if (!TryReadConstantRouteString(context.Model, arguments[0].Expression, out var constantPath))
            {
                assembler.AddWarning(
                    $"Minimal API route not modeled: {context.Entry.RelativePath} '{name}(...)' — the route pattern is not a constant string");
                return;
            }

            rawPath = constantPath;
        }

        List<string> verbs;
        if (name == "MapMethods")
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
            verbs = new List<string> { fixedVerb };
        }

        var handlerArguments = name == "MapHealthChecks" ? arguments.Skip(arguments.Count) : arguments.Skip(isFallbackWithoutPattern ? 0 : 1);
        var handlerRecord = ResolveHandler(context, handlerArguments);
        var receiver = invocation.Expression is MemberAccessExpressionSyntax receiverAccess ? receiverAccess.Expression : null;
        var prefix = receiver is null ? new KnownPrefix([], false) : EvaluateGroupPrefix(context.Model, receiver, 0, context.Registry);
        var runtimeConditional = IsRuntimeConditional(context.Model, invocation);
        context.Registry.MinimalRoutes.Registrations.Add(new RouteRegistration(
            context.Entry,
            invocation,
            name,
            verbs.Select(CapText).ToList(),
            CapText(rawPath),
            handlerRecord,
            semanticBasis,
            context.Entry.PathUncertain || IsConfigurationDependent(context.Entry, invocation) || runtimeConditional,
            prefix,
            RuntimeConditional: runtimeConditional,
            Container: ContainingMethod(context.Model, invocation)));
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
            else if (context.Model.GetSymbolInfo(initializer).Symbol is IFieldSymbol { IsStatic: true } field &&
                     field.ContainingType.ToDisplayString() == "Microsoft.AspNetCore.Http.HttpMethods")
            {
                // HttpMethods.Head is a static readonly string (not a constant): its name is the verb.
                verbs.Add(field.Name.ToUpperInvariant());
            }
        }

        return verbs;
    }

    private static NodeRecord? ResolveHandler(CallContext context, IEnumerable<ArgumentSyntax> arguments)
    {
        foreach (var argument in arguments)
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

    private static string AttributeSimpleName(NameSyntax name) => name switch
    {
        SimpleNameSyntax simple => simple.Identifier.ValueText,
        QualifiedNameSyntax qualified => qualified.Right.Identifier.ValueText,
        AliasQualifiedNameSyntax alias => alias.Name.Identifier.ValueText,
        _ => name.ToString(),
    };
}
