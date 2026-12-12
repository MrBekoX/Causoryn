using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* ASP.NET Core Minimal API helpers (R-08): Asp.Versioning / fluent   */
    /* RouteGroupBuilder chains, source helper tracing & test exclusion   */
    /* ------------------------------------------------------------------ */

    private const string AspNetCoreFrameworkLabel = "aspnet-core";
    private const string EndpointConventionBuilderInterface = "Microsoft.AspNetCore.Builder.IEndpointConventionBuilder";
    private const string VersionedEndpointRouteBuilderInterface = "Asp.Versioning.Builder.IVersionedEndpointRouteBuilder";

    private static readonly string[] UnresolvedFluentPrefixes =
    {
        "With",
        "Require",
        "HasApiVersion",
        "HasDeprecatedApiVersion",
        "Produces",
        "AddEndpointFilter",
    };

    private static readonly HashSet<string> UnresolvedFluentNames = new(StringComparer.Ordinal)
    {
        "NewVersionedApi",
        "MapToApiVersion",
        "ReportApiVersions",
        "IsApiVersionNeutral",
        "AllowAnonymous",
        "CacheOutput",
        "DisableAntiforgery",
        "DisableHttpMetrics",
        "Accepts",
        "ExcludeFromDescription",
        "ShortCircuit",
        "Finally",
    };

    /**
     * Reads a compile-time constant string or `string.Empty` (which is `static readonly`, not `const`).
     */
    private static bool TryReadConstantRouteString(SemanticModel model, ExpressionSyntax expression, out string text)
    {
        var value = model.GetConstantValue(expression);
        if (value.HasValue && value.Value is string constant)
        {
            text = constant;
            return true;
        }

        if (model.GetSymbolInfo(expression).Symbol is IFieldSymbol { IsStatic: true, Name: "Empty", ContainingType.SpecialType: SpecialType.System_String })
        {
            text = string.Empty;
            return true;
        }

        text = string.Empty;
        return false;
    }

    /**
     * True for external fluent convention / versioning builder calls that return their own route builder
     * without changing the URL prefix (e.g., `Microsoft.AspNetCore.*` `WithTags`/`RequireAuthorization`,
     * `Asp.Versioning.*` `WithApiVersionSet`/`HasApiVersion`/`MapToApiVersion`/`NewVersionedApi`,
     * or any external `TBuilder M<TBuilder>(this TBuilder) where TBuilder : IEndpointConventionBuilder`).
     */
    private static bool IsFluentBuilderPassthrough(IMethodSymbol method)
    {
        var unreduced = method.ReducedFrom ?? method;
        if (!unreduced.DeclaringSyntaxReferences.IsEmpty)
        {
            return false; // source helpers are traced directly via TryEvaluateSourceRouteBuilderHelper
        }

        var ns = unreduced.ContainingNamespace?.ToDisplayString() ?? string.Empty;
        if (method.IsExtensionMethod &&
            unreduced.Parameters.Length > 0 &&
            unreduced.Parameters[0].Type is ITypeParameterSymbol receiverParameter &&
            SymbolEqualityComparer.Default.Equals(unreduced.ReturnType, receiverParameter))
        {
            if (ns.StartsWith("Microsoft.AspNetCore", StringComparison.Ordinal) ||
                ns.StartsWith("Asp.Versioning", StringComparison.Ordinal) ||
                ns.StartsWith("Swashbuckle", StringComparison.Ordinal) ||
                ns.StartsWith("Scalar", StringComparison.Ordinal))
            {
                return true;
            }

            if (receiverParameter.ConstraintTypes.Any(constraint =>
                    constraint.ToDisplayString() is EndpointConventionBuilderInterface or EndpointRouteBuilderInterface))
            {
                return true;
            }
        }

        if (ns.StartsWith("Asp.Versioning", StringComparison.Ordinal) &&
            (IsEndpointBuilderType(unreduced.ReturnType) ||
             unreduced.ReturnType.ToDisplayString() == EndpointConventionBuilderInterface))
        {
            return true;
        }

        if (ns.StartsWith("Microsoft.AspNetCore", StringComparison.Ordinal) &&
            method.IsExtensionMethod &&
            unreduced.Parameters.Length > 0 &&
            IsEndpointBuilderType(unreduced.Parameters[0].Type) &&
            IsEndpointBuilderType(unreduced.ReturnType))
        {
            return true;
        }

        return false;
    }

    private static bool IsMapGroupMethod(IMethodSymbol? method)
    {
        if (method is null)
        {
            return true;
        }

        var owner = method.ContainingType?.ToDisplayString() ?? string.Empty;
        if (owner == EndpointRouteBuilderExtensions)
        {
            return true;
        }

        var ns = method.ContainingNamespace?.ToDisplayString() ?? string.Empty;
        return (ns.StartsWith("Microsoft.AspNetCore", StringComparison.Ordinal) ||
                ns.StartsWith("Asp.Versioning", StringComparison.Ordinal)) &&
               IsEndpointBuilderType(method.ReturnType);
    }

    private static bool IsUnresolvedFluentConventionCall(string name) =>
        UnresolvedFluentNames.Contains(name) ||
        UnresolvedFluentPrefixes.Any(prefix => name.StartsWith(prefix, StringComparison.Ordinal));

    private static GroupPrefix WithPrefixUnverified(GroupPrefix prefix) => prefix switch
    {
        KnownPrefix known => known with { IsVerified = false },
        ParameterPrefix parameter => parameter with { IsVerified = false },
        _ => prefix,
    };

    private const int MaxHelperReturnExpressions = 32;
    private const int MaxHelperSummaryEntries = 512;

    /**
     * Summarizes a source route-builder helper method once per `SymbolRegistry`
     * with cycle detection, return-branch cap, and memoization so branching helper
     * DAGs (`H0 -> H1(x2) -> ... -> Hk`) evaluate in linear time O(V).
     */
    private static bool TrySummarizeSourceRouteBuilderHelper(
        IMethodSymbol definition,
        SymbolRegistry registry,
        out GroupPrefix? summary)
    {
        if (registry.RouteBuilderHelperSummaries.TryGetValue(definition, out summary))
        {
            return true;
        }

        if (registry.ModelForTree is null ||
            registry.ActiveRouteBuilderHelpers.Count >= MaxGroupDepth ||
            registry.RouteBuilderHelperSummaries.Count >= MaxHelperSummaryEntries ||
            definition.DeclaringSyntaxReferences.Length != 1 ||
            definition.DeclaringSyntaxReferences[0].GetSyntax() is not MethodDeclarationSyntax methodDecl)
        {
            summary = null;
            return false;
        }

        // Cycle guard: active recursion returns uncacheable null so callers degrade honestly without looping.
        if (!registry.ActiveRouteBuilderHelpers.Add(definition))
        {
            summary = null;
            return false;
        }

        GroupPrefix? computed = null;
        try
        {
            var returnExpressions = CollectDirectReturnExpressions(methodDecl);
            if (returnExpressions.Count > 0 && returnExpressions.Count <= MaxHelperReturnExpressions)
            {
                var calleeModel = registry.ModelForTree(methodDecl.SyntaxTree);
                GroupPrefix? combined = null;
                var failed = false;
                foreach (var returnExpr in returnExpressions)
                {
                    var evaluated = EvaluateGroupPrefix(calleeModel, returnExpr, 0, registry);
                    if (evaluated is UnreadablePrefix)
                    {
                        failed = true;
                        break;
                    }

                    if (combined is null)
                    {
                        combined = evaluated;
                        continue;
                    }

                    if (CombineEquivalentPrefixes(combined, evaluated) is { } merged)
                    {
                        combined = merged;
                    }
                    else
                    {
                        failed = true;
                        break;
                    }
                }

                if (!failed)
                {
                    computed = combined;
                }
            }
        }
        finally
        {
            registry.ActiveRouteBuilderHelpers.Remove(definition);
        }

        registry.RouteBuilderHelperSummaries[definition] = computed;
        summary = computed;
        return true;
    }

    /**
     * Traces an in-workspace source helper or extension method returning an endpoint route builder
     * (e.g. `RouteGroupBuilder MapPosts(this RouteGroupBuilder group) { ... return group; }` or
     * `RouteGroupBuilder CreateV1(this WebApplication app) => app.MapGroup("/api/v1").WithApiVersionSet(...);`).
     */
    private static GroupPrefix? TryEvaluateSourceRouteBuilderHelper(
        SemanticModel callerModel,
        IMethodSymbol callee,
        InvocationExpressionSyntax invocation,
        SymbolRegistry? registry,
        int depth)
    {
        if (registry?.ModelForTree is null || depth >= MaxGroupDepth)
        {
            return null;
        }

        var definition = (callee.ReducedFrom ?? callee).OriginalDefinition;
        if (!IsEndpointBuilderType(callee.ReturnType) && !IsEndpointBuilderType(definition.ReturnType))
        {
            return null;
        }

        if (!TrySummarizeSourceRouteBuilderHelper(definition, registry, out var combined) || combined is null)
        {
            return null;
        }

        if (combined is KnownPrefix known)
        {
            return known;
        }

        if (combined is ParameterPrefix paramPrefix &&
            callerModel.GetOperation(invocation) is IInvocationOperation operation)
        {
            foreach (var argument in operation.Arguments)
            {
                if (argument.Parameter?.Name == paramPrefix.Parameter.Name &&
                    argument.Value.Syntax is ExpressionSyntax argExpr)
                {
                    var argPrefix = EvaluateGroupPrefix(callerModel, argExpr, depth + 1, registry);
                    if (!paramPrefix.IsVerified)
                    {
                        argPrefix = WithPrefixUnverified(argPrefix);
                    }

                    foreach (var segment in paramPrefix.Segments)
                    {
                        argPrefix = WithSegment(argPrefix, segment, paramPrefix.IsVerified);
                    }

                    return argPrefix;
                }
            }
        }

        return null;
    }

    private static List<ExpressionSyntax> CollectDirectReturnExpressions(MethodDeclarationSyntax methodDecl)
    {
        var results = new List<ExpressionSyntax>();
        if (methodDecl.ExpressionBody is not null)
        {
            results.Add(methodDecl.ExpressionBody.Expression);
            return results;
        }

        if (methodDecl.Body is null)
        {
            return results;
        }

        foreach (var node in methodDecl.Body.DescendantNodes(descend =>
                     descend is not (AnonymousFunctionExpressionSyntax or LocalFunctionStatementSyntax)))
        {
            if (node is ReturnStatementSyntax { Expression: { } expr })
            {
                results.Add(expr);
                if (results.Count > MaxHelperReturnExpressions)
                {
                    break;
                }
            }
        }

        return results;
    }

    private static GroupPrefix? CombineEquivalentPrefixes(GroupPrefix left, GroupPrefix right) => (left, right) switch
    {
        (KnownPrefix a, KnownPrefix b) when a.Segments.SequenceEqual(b.Segments, StringComparer.Ordinal) =>
            a with { IsVerified = a.IsVerified && b.IsVerified },
        (ParameterPrefix a, ParameterPrefix b) when
            SymbolEqualityComparer.Default.Equals(a.Parameter, b.Parameter) &&
            a.Segments.SequenceEqual(b.Segments, StringComparer.Ordinal) =>
            a with { IsVerified = a.IsVerified && b.IsVerified },
        _ => null,
    };

    /* ------------------------------------------------------------------ */
    /* Test-project / test-class / test-method route exclusion (R-08)     */
    /* ------------------------------------------------------------------ */

    private static bool IsTestRouteContext(CallContext context, InvocationExpressionSyntax invocation, NodeRecord? caller)
    {
        if (context.Entry.OwnerPath is { } ownerPath && context.Registry.TestProjectPaths.Contains(ownerPath))
        {
            return true;
        }

        if (caller?.Test is not null)
        {
            return true;
        }

        if (ContainingMethod(context.Model, invocation) is { } containing &&
            context.Registry.Detections.ContainsKey(containing))
        {
            return true;
        }

        foreach (var typeDecl in invocation.Ancestors().OfType<TypeDeclarationSyntax>())
        {
            if (context.Model.GetDeclaredSymbol(typeDecl) is INamedTypeSymbol typeSymbol &&
                context.Registry.TestTypes.Contains(typeSymbol.OriginalDefinition))
            {
                return true;
            }
        }

        return false;
    }

    private static bool IsTestController(SourceEntry entry, INamedTypeSymbol controller, SymbolRegistry registry) =>
        (entry.OwnerPath is { } ownerPath && registry.TestProjectPaths.Contains(ownerPath)) ||
        registry.TestTypes.Contains(controller.OriginalDefinition);
}
