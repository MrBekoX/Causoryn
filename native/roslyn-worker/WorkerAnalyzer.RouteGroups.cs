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
        GroupPrefix Prefix,
        bool IsControllerMap = false,
        bool RuntimeConditional = false,
        IMethodSymbol? Container = null);

    /** A `MapControllers`-family call whose receiver prefix is known: the controllers are mounted under it. */
    private sealed record ControllerMount(IReadOnlyList<string> Segments, bool IsVerified);

    private sealed record GroupCallSite(
        SourceEntry Entry,
        IReadOnlyList<(IParameterSymbol Parameter, GroupPrefix Prefix)> Arguments,
        bool Gated = false,
        bool RuntimeConditional = false,
        IMethodSymbol? Container = null);

    /** Registrations and the calls that hand a route group to another method, in visiting order. */
    private sealed class MinimalRouteScope
    {
        public List<RouteRegistration> Registrations { get; } = new();
        public List<GroupCallSite> CallSites { get; } = new();

        /** Every invocation of a source method, per callee: the call sites that decide whether a registration in the method runs. */
        public Dictionary<IMethodSymbol, List<(InvocationExpressionSyntax Site, SemanticModel Model)>> Invocations { get; } = new(SymbolEqualityComparer.Default);

        /** The readable, distinct mounts of the controllers (`MapControllers` and its siblings). */
        public List<ControllerMount> ControllerMounts { get; } = new();

        /** `MapControllers`-family calls whose receiver is not readable, or that stand in an `#if` region. */
        public int UnreadableControllerMaps { get; set; }

        /** Any `MapControllers`-family call was recorded. */
        public bool HasControllerMaps => ControllerMounts.Count > 0 || UnreadableControllerMaps > 0;
    }

    private static bool IsEndpointBuilderType(ITypeSymbol type) =>
        type.ToDisplayString() is EndpointRouteBuilderInterface or RouteGroupBuilderType or WebApplicationType or VersionedEndpointRouteBuilderInterface ||
        type.AllInterfaces.Any(i => i.ToDisplayString() == EndpointRouteBuilderInterface) ||
        (type is ITypeParameterSymbol typeParameter && typeParameter.ConstraintTypes.Any(IsEndpointBuilderType));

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
    private static GroupPrefix EvaluateGroupPrefix(SemanticModel model, ExpressionSyntax expression, int depth, SymbolRegistry? registry = null)
    {
        if (depth > MaxGroupDepth)
        {
            return new UnreadablePrefix("the group chain is too deep");
        }

        expression = Unwrap(expression);
        var type = model.GetTypeInfo(expression).Type;
        if (expression is InvocationExpressionSyntax invocation)
        {
            return EvaluateGroupInvocation(model, invocation, type, depth, registry);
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

                var fromInitializer = EvaluateGroupPrefix(model, initializer.Value, depth + 1, registry);
                return fromInitializer is UnreadablePrefix && (type is null || type.TypeKind == TypeKind.Error)
                    ? new KnownPrefix([], false)
                    : fromInitializer;
            case IParameterSymbol parameter:
                if (parameter.ContainingSymbol is IMethodSymbol { MethodKind: MethodKind.AnonymousFunction })
                {
                    return EvaluateLambdaParameterPrefix(model, parameter, type);
                }

                return new ParameterPrefix(parameter.OriginalDefinition, [], true);
            default:
                return type is null || type.TypeKind == TypeKind.Error
                    ? new KnownPrefix([], false)
                    : new UnreadablePrefix($"the route builder '{CapText(expression.ToString())}' is not a local variable, a parameter or a MapGroup call");
        }
    }

    private const string EndpointRoutingExtensions = "Microsoft.AspNetCore.Builder.EndpointRoutingApplicationBuilderExtensions";

    /**
     * A lambda parameter is the application's own route builder only when the lambda is the argument of the
     * framework's `UseEndpoints(Action<IEndpointRouteBuilder>)`, which passes the application builder. Any other
     * lambda (a helper that hands in a `MapGroup` result) receives a builder whose prefix the worker cannot read.
     */
    private static GroupPrefix EvaluateLambdaParameterPrefix(SemanticModel model, IParameterSymbol parameter, ITypeSymbol? type)
    {
        var unreadable = new UnreadablePrefix($"the lambda parameter '{parameter.Name}' is a route builder handed in by code other than UseEndpoints");
        var lambda = parameter.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax().AncestorsAndSelf().OfType<AnonymousFunctionExpressionSyntax>().FirstOrDefault();
        if (type is null || type.ToDisplayString() != EndpointRouteBuilderInterface ||
            lambda?.Parent is not ArgumentSyntax { Parent: ArgumentListSyntax { Parent: InvocationExpressionSyntax invocation } })
        {
            return unreadable;
        }

        var name = invocation.Expression switch
        {
            MemberAccessExpressionSyntax access => access.Name.Identifier.ValueText,
            IdentifierNameSyntax identifier => identifier.Identifier.ValueText,
            _ => null,
        };
        if (name != "UseEndpoints")
        {
            return unreadable;
        }

        var info = model.GetSymbolInfo(invocation);
        var methods = (info.Symbol is null ? info.CandidateSymbols : [info.Symbol]).OfType<IMethodSymbol>().ToList();
        if (methods.Count == 0)
        {
            return new KnownPrefix([], false); // the call does not bind: known-name rule, never verified
        }

        return methods.All(m => m.ContainingType.ToDisplayString() == EndpointRoutingExtensions)
            ? new KnownPrefix([], true)
            : unreadable;
    }

    private static GroupPrefix EvaluateGroupInvocation(SemanticModel model, InvocationExpressionSyntax invocation, ITypeSymbol? type, int depth, SymbolRegistry? registry)
    {
        var method = model.GetSymbolInfo(invocation).Symbol as IMethodSymbol;
        if (method is not null && TryEvaluateSourceRouteBuilderHelper(model, method, invocation, registry, depth) is { } fromHelper)
        {
            return fromHelper;
        }

        if (invocation.Expression is not MemberAccessExpressionSyntax access)
        {
            return new UnreadablePrefix("a route group comes from a call without a receiver");
        }

        var name = access.Name.Identifier.ValueText;
        if (name == "MapGroup" && IsMapGroupMethod(method))
        {
            var receiver = EvaluateGroupPrefix(model, access.Expression, depth + 1, registry);
            if (receiver is UnreadablePrefix || invocation.ArgumentList.Arguments.Count == 0)
            {
                return receiver is UnreadablePrefix ? receiver : new UnreadablePrefix("MapGroup has no prefix argument");
            }

            return TryReadConstantRouteString(model, invocation.ArgumentList.Arguments[0].Expression, out var text)
                ? WithSegment(receiver, CapText(text), method is not null)
                : new UnreadablePrefix("the MapGroup prefix is not a constant string");
        }

        if (method is not null && IsFluentBuilderPassthrough(method))
        {
            return EvaluateGroupPrefix(model, access.Expression, depth + 1, registry);
        }

        if (type is null || type.TypeKind == TypeKind.Error)
        {
            if (IsUnresolvedFluentConventionCall(name))
            {
                var receiver = EvaluateGroupPrefix(model, access.Expression, depth + 1, registry);
                if (receiver is not UnreadablePrefix)
                {
                    return WithPrefixUnverified(receiver);
                }
            }

            return new KnownPrefix([], false);
        }

        return new UnreadablePrefix($"the route builder comes from the call '{CapText(name)}', which is not MapGroup");
    }

    /** The locals of each scope (method, accessor, lambda, local function, or the whole file for top-level code) that are assigned, passed by ref/out or incremented: found once per scope. */
    private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<SyntaxNode, HashSet<ILocalSymbol>> ReassignedLocalsByScope = new();

    /** A local that is assigned after its declaration, passed by ref/out, or incremented has no single prefix. */
    private static bool IsReassigned(SemanticModel model, ILocalSymbol local, VariableDeclaratorSyntax declarator)
    {
        var scope = declarator.Ancestors().FirstOrDefault(a => a is BaseMethodDeclarationSyntax or AccessorDeclarationSyntax or LocalFunctionStatementSyntax or AnonymousFunctionExpressionSyntax or GlobalStatementSyntax)
                    ?? declarator.SyntaxTree.GetRoot();
        if (scope is GlobalStatementSyntax)
        {
            scope = declarator.SyntaxTree.GetRoot();
        }

        var reassigned = ReassignedLocalsByScope.GetValue(scope, node =>
        {
            var found = new HashSet<ILocalSymbol>(SymbolEqualityComparer.Default);
            foreach (var descendant in node.DescendantNodes())
            {
                ExpressionSyntax? target = descendant switch
                {
                    AssignmentExpressionSyntax assignment => assignment.Left,
                    ArgumentSyntax { RefKindKeyword.RawKind: not 0 } argument => argument.Expression,
                    PrefixUnaryExpressionSyntax { RawKind: (int)SyntaxKind.PreIncrementExpression or (int)SyntaxKind.PreDecrementExpression } prefix => prefix.Operand,
                    PostfixUnaryExpressionSyntax { RawKind: (int)SyntaxKind.PostIncrementExpression or (int)SyntaxKind.PostDecrementExpression } postfix => postfix.Operand,
                    _ => null,
                };
                if (target is IdentifierNameSyntax identifier && model.GetSymbolInfo(identifier).Symbol is ILocalSymbol assigned)
                {
                    found.Add(assigned);
                }
            }

            return found;
        });
        return reassigned.Contains(local);
    }

    /** A call of a source method that takes an endpoint route builder: the prefixes it passes, per parameter. */
    private static void CollectGroupCallSite(CallContext context, InvocationExpressionSyntax invocation)
    {
        if (context.Model.GetSymbolInfo(invocation).Symbol is not IMethodSymbol callee)
        {
            return;
        }

        var definition = (callee.ReducedFrom ?? callee).OriginalDefinition;
        if (definition.DeclaringSyntaxReferences.IsEmpty)
        {
            return;
        }

        RecordInvocation(context, definition, invocation);
        if (!definition.Parameters.Any(p => IsEndpointBuilderType(p.Type)))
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

            arguments.Add((parameter, EvaluateGroupPrefix(context.Model, expression, 0, context.Registry)));
        }

        if (arguments.Count > 0)
        {
            var runtime = IsRuntimeConditional(context.Model, invocation);
            var gated = context.Entry.PathUncertain || IsConfigurationDependent(context.Entry, invocation) || runtime;
            context.Registry.MinimalRoutes.CallSites.Add(new GroupCallSite(context.Entry, arguments, gated, runtime, ContainingMethod(context.Model, invocation)));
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

        // A call that hands the group over under a condition (or from a method every analysed call of which is conditional)
        // instantiates the registrations it reaches as gated: they exist only when that call runs.
        (bool Gated, bool Runtime) SiteGate(GroupCallSite site, (bool Gated, bool Runtime) outer)
        {
            if (outer.Gated)
            {
                return outer;
            }

            if (site.Gated)
            {
                return (true, site.RuntimeConditional);
            }

            return site.Container is { } container && AllCallsConditional(scope, container, 0) ? (true, true) : (false, false);
        }

        void Instantiate(IParameterSymbol parameter, IReadOnlyList<string> segments, bool verified, HashSet<IParameterSymbol> stack, (bool Gated, bool Runtime) gate)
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
                    var gated = gate.Gated && !registration.Gated ? registration with { Gated = true, RuntimeConditional = gate.Runtime || registration.RuntimeConditional } : registration;
                    EmitMinimalRoute(gated, segments.Concat(relative.Segments).ToList(), verified && relative.IsVerified, assembler, scope);
                }
            }

            if (callsByParameter.TryGetValue(parameter, out var calls))
            {
                foreach (var (site, calleeParameter, prefix) in calls)
                {
                    Instantiate(calleeParameter, segments.Concat(prefix.Segments).ToList(), verified && prefix.IsVerified, stack, SiteGate(site, gate));
                }
            }

            stack.Remove(parameter);
        }

        foreach (var registration in scope.Registrations)
        {
            switch (registration.Prefix)
            {
                case KnownPrefix known:
                    EmitMinimalRoute(registration, known.Segments, known.IsVerified, assembler, scope);
                    break;
                case UnreadablePrefix unreadable:
                    ReportUnreadableRegistration(scope, assembler, registration, $"the route group prefix is not readable ({unreadable.Reason})");
                    break;
            }
        }

        foreach (var site in scope.CallSites)
        {
            foreach (var (parameter, prefix) in site.Arguments)
            {
                if (prefix is KnownPrefix known)
                {
                    Instantiate(parameter, known.Segments, known.IsVerified, new HashSet<IParameterSymbol>(SymbolEqualityComparer.Default), SiteGate(site, (false, false)));
                }
            }
        }

        foreach (var registration in scope.Registrations.Where(r => r.Prefix is ParameterPrefix && !reached.Contains(r)))
        {
            ReportUnreadableRegistration(scope, assembler, registration, "the route group is a parameter of the registering method and no analysed call passes it a readable prefix");
        }
    }

    private static void ReportUnreadableRegistration(MinimalRouteScope scope, GraphAssembler assembler, RouteRegistration registration, string reason)
    {
        if (registration.IsControllerMap)
        {
            scope.UnreadableControllerMaps++;
            assembler.AddWarning(
                $"Controller route not modeled: {registration.Entry.RelativePath} '{registration.MethodName}(...)' — {reason}; the controllers it maps get no endpoint through this call");
            return;
        }

        assembler.AddWarning($"Minimal API route not modeled: {registration.Entry.RelativePath} '{registration.MethodName}(...)' — {reason}");
    }

    private static string GatedText(RouteRegistration registration, string what) => registration.RuntimeConditional
        ? $"the registration runs only under a run-time condition (an if or else branch, a ?: arm, a switch section, a catch, the right operand of &&, || or ??, or a ?. access), so {what} is not proven"
        : $"the call stands in a conditional-compilation region (#if) or in a file the project may not compile (an unevaluated Compile Remove), so {what} depends on the build configuration";

    private static void EmitMinimalRoute(RouteRegistration registration, IReadOnlyList<string> segments, bool prefixVerified, GraphAssembler assembler, MinimalRouteScope scope)
    {
        if (!registration.Gated && registration.Container is { } container && AllCallsConditional(scope, container, 0))
        {
            registration = registration with { Gated = true, RuntimeConditional = true };
        }

        if (registration.IsControllerMap)
        {
            if (registration.Gated)
            {
                scope.UnreadableControllerMaps++;
                assembler.AddWarning(
                    $"Controller route not modeled: {registration.Entry.RelativePath} '{registration.MethodName}(...)' — {GatedText(registration, "the mount of the controllers")}");
            }
            else if (!scope.ControllerMounts.Any(m => m.Segments.SequenceEqual(segments)))
            {
                scope.ControllerMounts.Add(new ControllerMount(segments.ToList(), prefixVerified && registration.SemanticBasis));
            }
            else if (prefixVerified && registration.SemanticBasis)
            {
                var index = scope.ControllerMounts.FindIndex(m => m.Segments.SequenceEqual(segments));
                scope.ControllerMounts[index] = scope.ControllerMounts[index] with { IsVerified = true };
            }

            return;
        }

        if (registration.Gated)
        {
            // An endpoint node has no resolution to cap: a registration inside a conditional-compilation region
            // exists in some build configurations only, so no endpoint is emitted.
            assembler.AddWarning(
                $"Minimal API route not modeled: {registration.Entry.RelativePath} '{registration.MethodName}(...)' — {GatedText(registration, "the route")}");
            return;
        }

        if (segments.Any(segment => segment.Contains("//", StringComparison.Ordinal)))
        {
            // RoutePatternParser rejects a group prefix with an empty segment when MapGroup is called: the application does not start.
            assembler.AddWarning(
                $"Minimal API route not modeled: {registration.Entry.RelativePath} '{registration.MethodName}(...)' — a MapGroup prefix has consecutive '/' separators; the framework rejects it at registration");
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
            var endpoint = WithDeclarationSpan(
                assembler.EnsureNode(
                    "Endpoint",
                    CapText($"{verb} {path}"),
                    entry.RelativePath,
                    new Dictionary<string, object> { ["method"] = verb, ["path"] = path, ["framework"] = AspNetCoreFrameworkLabel }),
                entry,
                registration.Site);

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
