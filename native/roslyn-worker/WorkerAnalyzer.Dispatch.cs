using System.Globalization;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* Polymorphic CHA dispatch (CS-01 / R-16) and delegates (CS-04)      */
    /* ------------------------------------------------------------------ */

    /** Candidate cap for polymorphic dispatch and delegate resolution (bounded, deterministic). */
    private const int MaxDispatchCandidates = 16;

    /**
     * Class Hierarchy Analysis (CHA) dispatch map built once after Phase 1 declarations:
     * maps virtual/abstract/override methods to concrete overrides and workspace interface
     * methods to concrete implementations across the analysis set.
     */
    private sealed class DispatchIndex
    {
        public static readonly DispatchIndex Empty = new();

        private readonly Dictionary<IMethodSymbol, List<IMethodSymbol>> _overrides =
            new(SymbolEqualityComparer.Default);
        private readonly Dictionary<IMethodSymbol, List<IMethodSymbol>> _implementations =
            new(SymbolEqualityComparer.Default);

        public void AddOverride(IMethodSymbol baseMethod, IMethodSymbol concreteOverride)
        {
            if (!_overrides.TryGetValue(baseMethod, out var list))
            {
                _overrides[baseMethod] = list = new List<IMethodSymbol>();
            }

            if (!list.Contains(concreteOverride, SymbolEqualityComparer.Default))
            {
                list.Add(concreteOverride);
            }
        }

        public void AddImplementation(IMethodSymbol ifaceMethod, IMethodSymbol concreteImpl)
        {
            if (!_implementations.TryGetValue(ifaceMethod, out var list))
            {
                _implementations[ifaceMethod] = list = new List<IMethodSymbol>();
            }

            if (!list.Contains(concreteImpl, SymbolEqualityComparer.Default))
            {
                list.Add(concreteImpl);
            }
        }

        public IReadOnlyList<IMethodSymbol> GetOverrides(IMethodSymbol method) =>
            _overrides.TryGetValue(method, out var list) ? list : Array.Empty<IMethodSymbol>();

        public IReadOnlyList<IMethodSymbol> GetImplementations(IMethodSymbol ifaceMethod) =>
            _implementations.TryGetValue(ifaceMethod, out var list) ? list : Array.Empty<IMethodSymbol>();
    }

    private static DispatchIndex BuildDispatchIndex(SymbolRegistry registry)
    {
        var index = new DispatchIndex();
        var seenTypes = new HashSet<INamedTypeSymbol>(SymbolEqualityComparer.Default);
        foreach (var rawType in registry.ConcreteTypes)
        {
            var type = rawType.OriginalDefinition;
            if (type.IsAbstract || !seenTypes.Add(type))
            {
                continue;
            }

            foreach (var member in type.GetMembers().OfType<IMethodSymbol>())
            {
                if (member.IsStatic || member.IsAbstract || member.MethodKind != MethodKind.Ordinary || !member.IsOverride)
                {
                    continue;
                }

                var concrete = member.OriginalDefinition;
                var guard = 0;
                for (var over = concrete.OverriddenMethod; over is not null && guard < MaxAttributeBaseChain; over = over.OverriddenMethod, guard += 1)
                {
                    index.AddOverride(over.OriginalDefinition, concrete);
                }
            }

            foreach (var iface in type.AllInterfaces)
            {
                if (iface.OriginalDefinition.DeclaringSyntaxReferences.IsEmpty)
                {
                    continue; // skip external metadata interfaces
                }

                foreach (var ifaceMethod in iface.GetMembers().OfType<IMethodSymbol>())
                {
                    if (ifaceMethod.IsStatic || ifaceMethod.MethodKind != MethodKind.Ordinary)
                    {
                        continue;
                    }

                    if (type.FindImplementationForInterfaceMember(ifaceMethod) is IMethodSymbol impl &&
                        !impl.IsAbstract &&
                        !impl.DeclaringSyntaxReferences.IsEmpty)
                    {
                        index.AddImplementation(ifaceMethod.OriginalDefinition, impl.OriginalDefinition);
                    }
                }
            }
        }

        return index;
    }

    private static bool IsBaseInvocation(InvocationExpressionSyntax invocation) =>
        invocation.Expression is MemberAccessExpressionSyntax access && Unwrap(access.Expression) is BaseExpressionSyntax;

    private static string MethodCandidateName(SymbolRegistry registry, IMethodSymbol method)
    {
        var hit = RegistryLookupPlain(registry, method);
        if (hit is not null)
        {
            return hit.Node.QualifiedName;
        }

        return MemberQualifiedName(TypeQualifiedName(method.ContainingType), method.Name);
    }

    /**
     * Returns an AmbiguityOut when an in-workspace call dispatches dynamically (interface method,
     * abstract method, or virtual/override method overridden in the analysis set). Returns null
     * when the call is statically bound (non-virtual, static, `base.M()`, sealed override,
     * method on a sealed class/struct, or virtual method with no override in the analysis set).
     */
    private static AmbiguityOut? TryResolvePolymorphicDispatch(
        CallContext context,
        InvocationExpressionSyntax invocation,
        ISymbol symbol,
        NodeRecord target)
    {
        if (symbol is not IMethodSymbol method ||
            method.IsStatic ||
            method.MethodKind is not (MethodKind.Ordinary or MethodKind.ExplicitInterfaceImplementation) ||
            IsBaseInvocation(invocation))
        {
            return null;
        }

        var containing = method.ContainingType;
        if (containing is null)
        {
            return null;
        }

        var original = method.OriginalDefinition;
        if (containing.TypeKind == TypeKind.Interface)
        {
            var names = context.Registry.Dispatch.GetImplementations(original)
                .Select(impl => MethodCandidateName(context.Registry, impl))
                .ToList();
            if (!original.IsAbstract || names.Count == 0)
            {
                names.Add(target.Node.QualifiedName);
            }

            var reason = names.Count == 1 && names[0] == target.Node.QualifiedName && original.IsAbstract
                ? $"Interface method call {target.Node.QualifiedName} dispatches dynamically at run time; no concrete implementation was found in the analysis set (heuristic)."
                : $"Interface method call {target.Node.QualifiedName} dispatches dynamically at run time to concrete implementation(s) (heuristic).";
            return BoundedDispatchAmbiguity(names, reason);
        }

        if (original.IsAbstract)
        {
            var names = context.Registry.Dispatch.GetOverrides(original)
                .Select(ov => MethodCandidateName(context.Registry, ov))
                .ToList();
            if (names.Count == 0)
            {
                names.Add(target.Node.QualifiedName);
            }

            var reason = names.Count == 1 && names[0] == target.Node.QualifiedName
                ? $"Abstract method call {target.Node.QualifiedName} dispatches dynamically at run time; no concrete override was found in the analysis set (heuristic)."
                : $"Abstract method call {target.Node.QualifiedName} dispatches dynamically at run time to concrete override(s) (heuristic).";
            return BoundedDispatchAmbiguity(names, reason);
        }

        if (original.IsSealed || containing.IsSealed || containing.TypeKind is TypeKind.Struct or TypeKind.Enum)
        {
            return null;
        }

        if (original.IsVirtual || original.IsOverride)
        {
            var overrides = context.Registry.Dispatch.GetOverrides(original);
            if (overrides.Count == 0)
            {
                return null;
            }

            var names = new List<string>(overrides.Count + 1) { target.Node.QualifiedName };
            foreach (var ov in overrides)
            {
                names.Add(MethodCandidateName(context.Registry, ov));
            }

            return BoundedDispatchAmbiguity(
                names,
                $"Virtual method call {target.Node.QualifiedName} is overridden in the analysis set and dispatches dynamically at run time (heuristic).");
        }

        return null;
    }

    private static AmbiguityOut BoundedDispatchAmbiguity(IReadOnlyList<string> rawNames, string baseReason)
    {
        var distinct = rawNames
            .Select(CapText)
            .Distinct(StringComparer.Ordinal)
            .OrderBy(name => name, StringComparer.Ordinal)
            .ToList();
        var listed = distinct.Take(MaxDispatchCandidates).ToList();
        var reason = distinct.Count > listed.Count
            ? $"{baseReason} Only the first {listed.Count.ToString(CultureInfo.InvariantCulture)} of {distinct.Count.ToString(CultureInfo.InvariantCulture)} candidates are listed."
            : baseReason;
        return new AmbiguityOut { Candidates = listed, Reason = reason };
    }

    /* ------------------------------------------------------------------ */
    /* Delegate / method-group invocation resolution (CS-04)              */
    /* ------------------------------------------------------------------ */

    private static bool IsDelegateInvoke(ISymbol symbol) =>
        symbol is IMethodSymbol method &&
        (method.MethodKind == MethodKind.DelegateInvoke ||
         (method.ContainingType?.TypeKind == TypeKind.Delegate &&
          method.Name is "Invoke" or "BeginInvoke" or "EndInvoke"));

    private static void EmitDelegateCall(
        CallContext context,
        InvocationExpressionSyntax invocation,
        NodeRecord caller,
        IMethodSymbol delegateInvoke,
        bool gated,
        bool viaAlias,
        string? otherReason)
    {
        var externalName = ExternalQualifiedName(delegateInvoke);
        var targets = ResolveDelegateLocalTargets(context, invocation);
        var candidateNames = targets.Select(record => record.Node.QualifiedName).ToList();
        var suffix = gated
            ? $" Also gated: {GatedAmbiguity(viaAlias, externalName, otherReason).Reason}"
            : string.Empty;

        foreach (var target in targets)
        {
            var ambiguity = BoundedDispatchAmbiguity(
                candidateNames,
                $"Delegate invocation via {externalName} dispatches indirectly at run time; target {target.Node.QualifiedName} was resolved from a local method-group assignment (heuristic).{suffix}");
            AddCallEdges(
                context,
                caller,
                target,
                "heuristic",
                SpanEvidence(
                    context.Entry,
                    invocation,
                    "semantic-symbol",
                    $"CALLS: delegate invocation in {caller.Node.QualifiedName} was traced to local method-group target {target.Node.QualifiedName} (heuristic)."),
                ambiguity,
                inWorkspace: true);
        }

        var invokeCandidates = new List<string>(candidateNames) { externalName };
        var invokeReason = targets.Count > 0
            ? $"Delegate invocation {externalName} dispatches indirectly at run time (resolved local method-group target(s) emitted separately as heuristic CALLS).{suffix}"
            : $"Delegate invocation {externalName} dispatches indirectly at run time to an unknown target delegate (heuristic).{suffix}";
        var external = context.Assembler.EnsureExternal(externalName);
        AddCallEdges(
            context,
            caller,
            external,
            "heuristic",
            SpanEvidence(
                context.Entry,
                invocation,
                "semantic-symbol",
                $"CALLS: delegate invocation in {caller.Node.QualifiedName} targets {externalName} via delegate indirection (heuristic)."),
            BoundedDispatchAmbiguity(invokeCandidates, invokeReason),
            inWorkspace: false);
    }

    /**
     * Traces simple local delegate assignments (`Action step = Execute; step();`,
     * `Action step = new Action(Execute);`, `step = Other;`, `step += Other;`) in the
     * enclosing method/block scope to workspace method NodeRecords (sorted, capped <= 16).
     */
    private static List<NodeRecord> ResolveDelegateLocalTargets(CallContext context, InvocationExpressionSyntax invocation)
    {
        var receiver = invocation.Expression is MemberAccessExpressionSyntax access &&
                       access.Name.Identifier.ValueText is "Invoke" or "BeginInvoke" or "EndInvoke"
            ? Unwrap(access.Expression)
            : Unwrap(invocation.Expression);
        if (context.Model.GetSymbolInfo(receiver).Symbol is not ILocalSymbol local)
        {
            return new List<NodeRecord>();
        }

        var declarator = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() as VariableDeclaratorSyntax;
        var scope = declarator?.Ancestors().FirstOrDefault(a =>
                        a is BaseMethodDeclarationSyntax or AccessorDeclarationSyntax or LocalFunctionStatementSyntax or AnonymousFunctionExpressionSyntax)
                    ?? invocation.Ancestors().FirstOrDefault(a =>
                        a is BaseMethodDeclarationSyntax or AccessorDeclarationSyntax or LocalFunctionStatementSyntax or AnonymousFunctionExpressionSyntax)
                    ?? context.Entry.Tree.GetRoot();

        var assignedExpressions = new List<ExpressionSyntax>();
        if (declarator?.Initializer?.Value is { } initExpr)
        {
            assignedExpressions.Add(initExpr);
        }

        foreach (var assignment in scope.DescendantNodes().OfType<AssignmentExpressionSyntax>())
        {
            if (assignment.Kind() is not (SyntaxKind.SimpleAssignmentExpression or SyntaxKind.AddAssignmentExpression))
            {
                continue;
            }

            if (Unwrap(assignment.Left) is IdentifierNameSyntax id &&
                SymbolEqualityComparer.Default.Equals(context.Model.GetSymbolInfo(id).Symbol, local))
            {
                assignedExpressions.Add(assignment.Right);
            }
        }

        var resolved = new Dictionary<string, NodeRecord>(StringComparer.Ordinal);
        foreach (var rawExpr in assignedExpressions)
        {
            var expr = Unwrap(rawExpr);
            if (expr is ObjectCreationExpressionSyntax { ArgumentList.Arguments.Count: 1 } creation)
            {
                expr = Unwrap(creation.ArgumentList.Arguments[0].Expression);
            }
            else if (expr is ImplicitObjectCreationExpressionSyntax { ArgumentList.Arguments.Count: 1 } implicitCreation)
            {
                expr = Unwrap(implicitCreation.ArgumentList.Arguments[0].Expression);
            }

            if (expr is AnonymousFunctionExpressionSyntax)
            {
                continue; // calls inside lambdas are already visited under the enclosing caller
            }

            var targetInfo = context.Model.GetSymbolInfo(expr);
            var methods = targetInfo.Symbol is IMethodSymbol single
                ? new[] { single }
                : targetInfo.CandidateSymbols.OfType<IMethodSymbol>().ToArray();
            foreach (var targetMethod in methods)
            {
                if (IsDelegateInvoke(targetMethod))
                {
                    continue;
                }

                var record = ResolveTargetRecord(context, targetMethod);
                if (record is not null && !resolved.ContainsKey(record.Key))
                {
                    resolved.Add(record.Key, record);
                }
            }
        }

        return resolved.Values
            .OrderBy(r => r.Node.QualifiedName, StringComparer.Ordinal)
            .Take(MaxDispatchCandidates)
            .ToList();
    }
}
