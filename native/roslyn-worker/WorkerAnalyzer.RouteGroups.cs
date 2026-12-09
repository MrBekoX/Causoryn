using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* Minimal API route groups (`MapGroup`)                               */
    /* Source: dotnet/aspnetcore v10.0.15 Http.Routing                     */
    /*   RoutePatternFactory.Combine: left.TrimEnd('/') + "/" + right.TrimStart('/'), */
    /*   applied outer group first, endpoint pattern last.                 */
    /* ------------------------------------------------------------------ */

    private const string EndpointRouteBuilderInterface = "Microsoft.AspNetCore.Routing.IEndpointRouteBuilder";
    private const string WebApplicationType = "Microsoft.AspNetCore.Builder.WebApplication";
    private const string RouteGroupBuilderType = "Microsoft.AspNetCore.Routing.RouteGroupBuilder";
    private const int MaxGroupDepth = 24;

    /** The group prefix an endpoint registration is made on. */
    private abstract record GroupPrefix;

    /** A prefix known here: the `MapGroup` patterns from the application root, outer first. */
    private sealed record KnownPrefix(IReadOnlyList<string> Segments, bool IsVerified) : GroupPrefix;

    /** Relative to a parameter of the method that registers it: the callers supply the leading prefix. */
    private sealed record ParameterPrefix(IParameterSymbol Parameter, IReadOnlyList<string> Segments, bool IsVerified) : GroupPrefix;

    private sealed record UnreadablePrefix(string Reason) : GroupPrefix;

    private sealed record RouteRegistration(
        SourceEntry Entry,
        InvocationExpressionSyntax Site,
        string MethodName,
        IReadOnlyList<string> Verbs,
        string Pattern,
        NodeRecord? Handler,
        bool SemanticBasis,
        bool Gated,
        GroupPrefix Prefix);

    private sealed record GroupCallSite(
        SourceEntry Entry,
        IReadOnlyList<(IParameterSymbol Parameter, GroupPrefix Prefix)> Arguments);

    /** Registrations and the calls that hand a route group to another method, in visiting order. */
    private sealed class MinimalRouteScope
    {
        public List<RouteRegistration> Registrations { get; } = new();
        public List<GroupCallSite> CallSites { get; } = new();
    }

    private static bool IsEndpointBuilderType(ITypeSymbol type) =>
        type.ToDisplayString() == EndpointRouteBuilderInterface ||
        type.AllInterfaces.Any(i => i.ToDisplayString() == EndpointRouteBuilderInterface);

    private static GroupPrefix WithSegment(GroupPrefix prefix, string segment, bool verified) => prefix switch
    {
        KnownPrefix known => new KnownPrefix(known.Segments.Append(segment).ToList(), known.IsVerified && verified),
        ParameterPrefix parameter => new ParameterPrefix(parameter.Parameter, parameter.Segments.Append(segment).ToList(), parameter.IsVerified && verified),
        _ => prefix,
    };

    private static ExpressionSyntax Unwrap(ExpressionSyntax expression)
    {
        while (true)
        {
            switch (expression)
            {
                case ParenthesizedExpressionSyntax parenthesized:
                    expression = parenthesized.Expression;
                    break;
                case PostfixUnaryExpressionSyntax { RawKind: (int)SyntaxKind.SuppressNullableWarningExpression } postfix:
                    expression = postfix.Operand;
                    break;
                case CastExpressionSyntax cast:
                    expression = cast.Expression;
                    break;
                default:
                    return expression;
            }
        }
    }

    /**
     * The prefix of the route builder an expression denotes: the application (`WebApplication`) is the root;
     * `x.MapGroup("/p")` appends `/p` to the prefix of `x`; a fluent convention call that returns its own
     * builder (`WithTags`, `RequireAuthorization`) keeps it; a local variable has the prefix of its initializer
     * (when nothing else assigns it); a method parameter is relative to its callers.
     */
    private static GroupPrefix EvaluateGroupPrefix(SemanticModel model, ExpressionSyntax expression, int depth)
    {
        if (depth > MaxGroupDepth)
        {
            return new UnreadablePrefix("the group chain is too deep");
        }

        expression = Unwrap(expression);
        var type = model.GetTypeInfo(expression).Type;
        if (expression is InvocationExpressionSyntax invocation)
        {
            return EvaluateGroupInvocation(model, invocation, type, depth);
        }

        if (type is { TypeKind: not TypeKind.Error } && type.ToDisplayString() == WebApplicationType)
        {
            return new KnownPrefix([], true);
        }

        var symbol = model.GetSymbolInfo(expression).Symbol;
        switch (symbol)
        {
            case ILocalSymbol local when local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is VariableDeclaratorSyntax { Initializer: { } initializer } declarator:
                if (IsReassigned(model, local, declarator))
                {
                    return new UnreadablePrefix($"the variable '{local.Name}' is assigned more than once");
                }

                var fromInitializer = EvaluateGroupPrefix(model, initializer.Value, depth + 1);
                return fromInitializer is UnreadablePrefix && (type is null || type.TypeKind == TypeKind.Error)
                    ? new KnownPrefix([], false)
                    : fromInitializer;
            case IParameterSymbol parameter:
                if (parameter.ContainingSymbol is IMethodSymbol { MethodKind: MethodKind.AnonymousFunction })
                {
                    // UseEndpoints(endpoints => ...): the framework passes the application's own builder.
                    return type is not null && type.ToDisplayString() == EndpointRouteBuilderInterface
                        ? new KnownPrefix([], true)
                        : new UnreadablePrefix($"the lambda parameter '{parameter.Name}' is not an endpoint route builder");
                }

                return new ParameterPrefix(parameter.OriginalDefinition, [], true);
            default:
                return type is null || type.TypeKind == TypeKind.Error
                    ? new KnownPrefix([], false)
                    : new UnreadablePrefix($"the route builder '{CapText(expression.ToString())}' is not a local variable, a parameter or a MapGroup call");
        }
    }

    private static GroupPrefix EvaluateGroupInvocation(SemanticModel model, InvocationExpressionSyntax invocation, ITypeSymbol? type, int depth)
    {
        if (invocation.Expression is not MemberAccessExpressionSyntax access)
        {
            return new UnreadablePrefix("a route group comes from a call without a receiver");
        }

        var method = model.GetSymbolInfo(invocation).Symbol as IMethodSymbol;
        var name = access.Name.Identifier.ValueText;
        if (name == "MapGroup" && (method is null || method.ContainingType.ToDisplayString() == EndpointRouteBuilderExtensions))
        {
            var receiver = EvaluateGroupPrefix(model, access.Expression, depth + 1);
            if (receiver is UnreadablePrefix || invocation.ArgumentList.Arguments.Count == 0)
            {
                return receiver is UnreadablePrefix ? receiver : new UnreadablePrefix("MapGroup has no prefix argument");
            }

            var value = model.GetConstantValue(invocation.ArgumentList.Arguments[0].Expression);
            return value.HasValue && value.Value is string text
                ? WithSegment(receiver, CapText(text), method is not null)
                : new UnreadablePrefix("the MapGroup prefix is not a constant string");
        }

        // `WithTags`, `RequireAuthorization` ...: `TBuilder M<TBuilder>(this TBuilder builder, ...)` returns its own receiver.
        if (method is { IsExtensionMethod: true, ReducedFrom: { } unreduced } &&
            unreduced.Parameters.Length > 0 &&
            unreduced.Parameters[0].Type is ITypeParameterSymbol receiverParameter &&
            SymbolEqualityComparer.Default.Equals(unreduced.ReturnType, receiverParameter) &&
            unreduced.ContainingNamespace.ToDisplayString().StartsWith("Microsoft.AspNetCore", StringComparison.Ordinal))
        {
            return EvaluateGroupPrefix(model, access.Expression, depth + 1);
        }

        return type is null || type.TypeKind == TypeKind.Error
            ? new KnownPrefix([], false)
            : new UnreadablePrefix($"the route builder comes from the call '{CapText(name)}', which is not MapGroup");
    }

    /** A local that is assigned after its declaration, passed by ref/out, or incremented has no single prefix. */
    private static bool IsReassigned(SemanticModel model, ILocalSymbol local, VariableDeclaratorSyntax declarator)
    {
        var scope = declarator.Ancestors().FirstOrDefault(a => a is BaseMethodDeclarationSyntax or AccessorDeclarationSyntax or LocalFunctionStatementSyntax or AnonymousFunctionExpressionSyntax or GlobalStatementSyntax)
                    ?? declarator.SyntaxTree.GetRoot();
        if (scope is GlobalStatementSyntax)
        {
            scope = declarator.SyntaxTree.GetRoot();
        }

        foreach (var node in scope.DescendantNodes())
        {
            ExpressionSyntax? target = node switch
            {
                AssignmentExpressionSyntax assignment => assignment.Left,
                ArgumentSyntax { RefKindKeyword.RawKind: not 0 } argument => argument.Expression,
                PrefixUnaryExpressionSyntax prefix => prefix.Operand,
                PostfixUnaryExpressionSyntax postfix => postfix.Operand,
                _ => null,
            };
            if (target is IdentifierNameSyntax identifier && identifier.Identifier.ValueText == local.Name &&
                SymbolEqualityComparer.Default.Equals(model.GetSymbolInfo(identifier).Symbol, local))
            {
                return true;
            }
        }

        return false;
    }

    /** A call of a source method that takes an endpoint route builder: the prefixes it passes, per parameter. */
    private static void CollectGroupCallSite(CallContext context, InvocationExpressionSyntax invocation)
    {
        if (context.Model.GetSymbolInfo(invocation).Symbol is not IMethodSymbol callee)
        {
            return;
        }

        var definition = (callee.ReducedFrom ?? callee).OriginalDefinition;
        if (definition.DeclaringSyntaxReferences.IsEmpty || !definition.Parameters.Any(p => IsEndpointBuilderType(p.Type)))
        {
            return;
        }

        if (context.Model.GetOperation(invocation) is not IInvocationOperation operation)
        {
            return;
        }

        var arguments = new List<(IParameterSymbol, GroupPrefix)>();
        foreach (var argument in operation.Arguments)
        {
            var parameter = definition.Parameters.FirstOrDefault(p => p.Name == argument.Parameter?.Name);
            if (parameter is null || !IsEndpointBuilderType(parameter.Type) || argument.Value.Syntax is not ExpressionSyntax expression)
            {
                continue;
            }

            arguments.Add((parameter, EvaluateGroupPrefix(context.Model, expression, 0)));
        }

        if (arguments.Count > 0)
        {
            context.Registry.MinimalRoutes.CallSites.Add(new GroupCallSite(context.Entry, arguments));
        }
    }

    private static string CombineGroupPatterns(string left, string right) =>
        $"{left.TrimEnd('/')}/{right.TrimStart('/')}";

    /**
     * Emits the Endpoint nodes and ROUTES_TO edges of every registration whose group prefix is known: directly,
     * or through the call sites that hand a route group to the method that registers it. A prefix that is not
     * readable, or a registering method no analysed call reaches with a readable prefix, emits nothing and warns.
     */
    private static void FinishMinimalApiRoutes(SymbolRegistry registry, GraphAssembler assembler)
    {
        var scope = registry.MinimalRoutes;
        var byParameter = new Dictionary<IParameterSymbol, List<RouteRegistration>>(SymbolEqualityComparer.Default);
        var reached = new HashSet<RouteRegistration>();
        foreach (var registration in scope.Registrations)
        {
            if (registration.Prefix is ParameterPrefix parameterPrefix)
            {
                if (!byParameter.TryGetValue(parameterPrefix.Parameter, out var list))
                {
                    byParameter[parameterPrefix.Parameter] = list = new List<RouteRegistration>();
                }

                list.Add(registration);
            }
        }

        var callsByParameter = new Dictionary<IParameterSymbol, List<(GroupCallSite Site, IParameterSymbol Parameter, ParameterPrefix Prefix)>>(SymbolEqualityComparer.Default);
        foreach (var site in scope.CallSites)
        {
            foreach (var (parameter, prefix) in site.Arguments)
            {
                if (prefix is ParameterPrefix parameterPrefix)
                {
                    if (!callsByParameter.TryGetValue(parameterPrefix.Parameter, out var list))
                    {
                        callsByParameter[parameterPrefix.Parameter] = list = new();
                    }

                    list.Add((site, parameter, parameterPrefix));
                }
            }
        }

        void Instantiate(IParameterSymbol parameter, IReadOnlyList<string> segments, bool verified, HashSet<IParameterSymbol> stack)
        {
            if (!stack.Add(parameter) || stack.Count > 8)
            {
                return;
            }

            if (byParameter.TryGetValue(parameter, out var registrations))
            {
                foreach (var registration in registrations)
                {
                    var relative = (ParameterPrefix)registration.Prefix;
                    reached.Add(registration);
                    EmitMinimalRoute(registration, segments.Concat(relative.Segments).ToList(), verified && relative.IsVerified, assembler);
                }
            }

            if (callsByParameter.TryGetValue(parameter, out var calls))
            {
                foreach (var (_, calleeParameter, prefix) in calls)
                {
                    Instantiate(calleeParameter, segments.Concat(prefix.Segments).ToList(), verified && prefix.IsVerified, stack);
                }
            }

            stack.Remove(parameter);
        }

        foreach (var registration in scope.Registrations)
        {
            switch (registration.Prefix)
            {
                case KnownPrefix known:
                    EmitMinimalRoute(registration, known.Segments, known.IsVerified, assembler);
                    break;
                case UnreadablePrefix unreadable:
                    assembler.AddWarning(
                        $"Minimal API route not modeled: {registration.Entry.RelativePath} '{registration.MethodName}(...)' — the route group prefix is not readable ({unreadable.Reason})");
                    break;
            }
        }

        foreach (var site in scope.CallSites)
        {
            foreach (var (parameter, prefix) in site.Arguments)
            {
                if (prefix is KnownPrefix known)
                {
                    Instantiate(parameter, known.Segments, known.IsVerified, new HashSet<IParameterSymbol>(SymbolEqualityComparer.Default));
                }
            }
        }

        foreach (var registration in scope.Registrations.Where(r => r.Prefix is ParameterPrefix && !reached.Contains(r)))
        {
            assembler.AddWarning(
                $"Minimal API route not modeled: {registration.Entry.RelativePath} '{registration.MethodName}(...)' — the route group is a parameter of the registering method and no analysed call passes it a readable prefix");
        }
    }

    private static void EmitMinimalRoute(RouteRegistration registration, IReadOnlyList<string> segments, bool prefixVerified, GraphAssembler assembler)
    {
        if (registration.Gated)
        {
            // An endpoint node has no resolution to cap: a registration inside a conditional-compilation region
            // exists in some build configurations only, so no endpoint is emitted.
            assembler.AddWarning(
                $"Minimal API route not modeled: {registration.Entry.RelativePath} '{registration.MethodName}(...)' — the registration stands in a conditional-compilation region (#if), so the route depends on the build configuration");
            return;
        }

        string? prefix = null;
        foreach (var segment in segments)
        {
            prefix = prefix is null ? segment : CombineGroupPatterns(prefix, segment);
        }

        var path = CapText(prefix is null ? registration.Pattern : CombineGroupPatterns(prefix, registration.Pattern));
        var entry = registration.Entry;
        if (path.Contains("//", StringComparison.Ordinal))
        {
            assembler.AddWarning(
                $"Minimal API route not modeled: {entry.RelativePath} '{registration.MethodName}(...)' — the pattern '{path}' has consecutive '/' separators; the framework rejects it at registration");
            return;
        }

        var semantic = registration.SemanticBasis && prefixVerified;
        foreach (var verb in registration.Verbs)
        {
            var endpoint = assembler.EnsureNode(
                "Endpoint",
                CapText($"{verb} {path}"),
                entry.RelativePath,
                new Dictionary<string, object> { ["method"] = verb, ["path"] = path });

            if (registration.Handler is null)
            {
                continue; // endpoint node korunur, uydurma kenar üretilmez
            }

            var reasons = new List<string>();
            if (!registration.SemanticBasis || !prefixVerified)
            {
                reasons.Add("Minimal API registration method recognized by the name rule; Microsoft.AspNetCore.Builder semantics could not be resolved.");
            }

            var basisText = semantic
                ? "EndpointRouteBuilderExtensions extension method verified by the semantic model"
                : "known-name rule";
            assembler.AddEdge("ROUTES_TO", endpoint, registration.Handler, semantic ? "verified" : "heuristic",
                SpanEvidence(entry, registration.Site, "route-attribute",
                    $"ROUTES_TO: minimal API registration '{verb} {path}' ({basisText}) was resolved to handler {registration.Handler.Node.QualifiedName}."),
                semantic
                    ? null
                    : new AmbiguityOut { Candidates = new List<string> { registration.MethodName }, Reason = string.Join(" ", reasons) });
        }
    }
}
