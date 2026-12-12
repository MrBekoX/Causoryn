using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* ASP.NET Core MVC attribute routes (controllers)                     */
    /* Source: dotnet/aspnetcore v10.0.15 Mvc.Core                         */
    /*   ControllerFeatureProvider.IsController,                           */
    /*   DefaultApplicationModelProvider (CreateControllerModel,           */
    /*   CreateActionModel, IsAction), ApplicationModelFactory.Flatten.    */
    /* ------------------------------------------------------------------ */

    private sealed class ControllerRouteContext
    {
        public required GraphAssembler Assembler { get; init; }
        public required SymbolRegistry Registry { get; init; }
        public required Dictionary<SyntaxTree, SourceEntry> EntryByTree { get; init; }
        public required Func<SourceEntry, SemanticModel> ModelFor { get; init; }
        public required MvcConfiguration Mvc { get; init; }

        /** Where the controllers are mounted: one entry per readable `MapControllers`-family receiver. Empty: no controller endpoint. */
        public required IReadOnlyList<ControllerMountPlan> Mounts { get; init; }

        /** The one-time warnings of the plan (conventions, a web application that never maps controllers) are issued with the first controller. */
        public required List<string> PlanWarnings { get; init; }
    }

    private readonly record struct AttributeSite(AttributeSyntax Node, SourceEntry Entry, SemanticModel Model);

    /** What makes the facts of one controller (or action) less than certain. */
    private sealed class RouteBasis
    {
        public List<string> HeuristicNames { get; } = new();
        public bool Gated { get; set; }
        public string? OpaqueBase { get; set; }

        public RouteBasis Copy()
        {
            var copy = new RouteBasis { Gated = Gated, OpaqueBase = OpaqueBase };
            copy.HeuristicNames.AddRange(HeuristicNames);
            return copy;
        }
    }

    private const string NonControllerAttributeType = $"{AspNetMvcNamespace}.NonControllerAttribute";
    private const string ControllerAttributeType = $"{AspNetMvcNamespace}.ControllerAttribute";
    private const string NonActionAttributeType = $"{AspNetMvcNamespace}.NonActionAttribute";
    private const string ActionNameAttributeType = $"{AspNetMvcNamespace}.ActionNameAttribute";
    private const string AreaAttributeType = $"{AspNetMvcNamespace}.AreaAttribute";

    private static void ExtractControllerRoutes(SourceEntry entry, INamedTypeSymbol controller, ControllerRouteContext context)
    {
        if (IsTestController(entry, controller, context.Registry))
        {
            return;
        }

        // ControllerFeatureProvider.IsController: a public, top-level, concrete, non-generic class.
        if (controller.IsAbstract || controller.IsStatic || controller.IsGenericType || controller.ContainingType is not null ||
            controller.DeclaredAccessibility != Accessibility.Public)
        {
            return;
        }

        var basis = new RouteBasis();
        var chain = new List<INamedTypeSymbol>();
        for (var current = controller; current is not null && current.SpecialType != SpecialType.System_Object; current = current.BaseType)
        {
            chain.Add(current);
            if (current.BaseType is { TypeKind: TypeKind.Error })
            {
                basis.OpaqueBase ??= "a base class of the controller could not be resolved";
            }
        }

        var classSites = new Dictionary<INamedTypeSymbol, List<AttributeSite>>(SymbolEqualityComparer.Default);
        foreach (var type in chain)
        {
            var isSource = type.DeclaringSyntaxReferences.Length > 0;
            classSites[type] = isSource ? SourceAttributes(type, context).ToList() : new List<AttributeSite>();
            if (!isSource && type.ContainingNamespace.ToDisplayString() != AspNetMvcNamespace)
            {
                basis.OpaqueBase ??= $"the base class {CapText(type.ToDisplayString())} is declared outside the analysed sources";
            }
        }

        var allClassSites = chain.SelectMany(type => classSites[type]).ToList();
        if (FindMvcAttribute(allClassSites, "NonController", NonControllerAttributeType, basis, out _) is not null)
        {
            return;
        }

        // ControllerBase itself carries [Controller] (inherited), so every class that derives from it is a controller.
        var derivesFromControllerBase = chain.Any(t => t.OriginalDefinition.ToDisplayString() == $"{AspNetMvcNamespace}.ControllerBase");
        if (!derivesFromControllerBase &&
            !controller.Name.EndsWith("Controller", StringComparison.OrdinalIgnoreCase) &&
            FindMvcAttribute(allClassSites, "Controller", ControllerAttributeType, basis, out _) is null)
        {
            return;
        }

        if (context.PlanWarnings.Count > 0)
        {
            foreach (var warning in context.PlanWarnings)
            {
                context.Assembler.AddWarning(warning);
            }

            context.PlanWarnings.Clear();
        }

        if (context.Mounts.Count == 0)
        {
            return;
        }

        foreach (var type in chain.Where(t => t.DeclaringSyntaxReferences.Length > 0))
        {
            foreach (var reference in type.DeclaringSyntaxReferences)
            {
                if (context.EntryByTree.TryGetValue(reference.SyntaxTree, out var declEntry) &&
                    (declEntry.PathUncertain || IsDeclarationConfigurationDependent(declEntry, reference.GetSyntax())))
                {
                    basis.Gated = true;
                }
            }
        }

        var controllerQualified = QualifiedTypeName(controller);
        var classRoutes = new List<RouteAttr>();
        foreach (var type in chain)
        {
            classRoutes = classSites[type].Select(s => ClassifyRouteAttribute(s.Node, s.Entry, s.Model)).OfType<RouteAttr>().ToList();
            if (classRoutes.Count > 0)
            {
                break;
            }
        }

        if (classRoutes.Any(a => a.Kind == RouteAttrKind.Unknown))
        {
            context.Assembler.AddWarning(
                $"Controller route not modeled: {controllerQualified} — a route attribute whose template cannot be read statically (a derived or user-defined IRouteTemplateProvider, or a non-constant template)");
            return;
        }

        basis.HeuristicNames.AddRange(classRoutes.Where(a => !a.Semantic).Select(a => a.SimpleName));
        var controllerSelectors = CreateSelectors(classRoutes).Where(s => s.Route is not null).ToList();

        var areaSite = FindMvcAttribute(allClassSites, "Area", AreaAttributeType, basis, out var areaExact);
        var area = areaSite is { } site && areaExact ? ConstantStringArgument(site) : null;
        var controllerName = controller.Name.EndsWith("Controller", StringComparison.OrdinalIgnoreCase)
            ? controller.Name.Substring(0, controller.Name.Length - "Controller".Length)
            : controller.Name;

        var notAttributeRouted = 0;
        foreach (var (action, actionBasis) in EnumerateActions(chain, context))
        {
            var routed = EmitActionRoutes(entry, controller, action, controllerSelectors, controllerName, area, areaSite is not null,
                basis, actionBasis, context);
            if (!routed)
            {
                notAttributeRouted++;
            }
        }

        if (notAttributeRouted > 0)
        {
            context.Assembler.AddWarning(
                $"Controller route not modeled: {controllerQualified} — {notAttributeRouted} action(s) have no attribute route; a convention routing template cannot be determined statically (unsupportedConstructs: convention-routing-templates)");
        }
    }

    private static string QualifiedTypeName(INamedTypeSymbol type)
    {
        var names = new List<string>();
        for (INamedTypeSymbol? current = type; current is not null; current = current.ContainingType)
        {
            names.Add(current.Name);
        }

        names.Reverse();
        var ns = type.ContainingNamespace is { IsGlobalNamespace: false } containing ? containing.ToDisplayString() : string.Empty;
        return CapText(ns.Length == 0 ? string.Join(".", names) : $"{ns}.{string.Join(".", names)}");
    }

    /**
     * `GetMethods()` of the concrete controller as `IsAction` filters it: public instance methods of the class and
     * its base classes (an override replaces the method it overrides), not static, abstract, generic, special-name,
     * `[NonAction]`, overrides of `object` members or the `IDisposable.Dispose` implementation.
     */
    private static IEnumerable<(IMethodSymbol Method, RouteBasis Basis)> EnumerateActions(
        List<INamedTypeSymbol> chain,
        ControllerRouteContext context)
    {
        var overridden = new HashSet<IMethodSymbol>(SymbolEqualityComparer.Default);
        foreach (var type in chain)
        {
            foreach (var method in type.GetMembers().OfType<IMethodSymbol>())
            {
                if (method.MethodKind != MethodKind.Ordinary || method.IsImplicitlyDeclared)
                {
                    continue;
                }

                var definition = method.OriginalDefinition;
                if (overridden.Contains(definition))
                {
                    continue;
                }

                for (var over = definition.OverriddenMethod; over is not null; over = over.OverriddenMethod)
                {
                    overridden.Add(over.OriginalDefinition);
                }

                var basis = new RouteBasis();
                if (IsAction(method, definition, context, basis))
                {
                    yield return (method, basis);
                }
            }
        }
    }

    /** Metadata members have no syntax: their attributes come from the symbol (the framework's ControllerBase helpers are [NonAction]). */
    private static bool HasAttributeOfType(ISymbol symbol, string fullName)
    {
        foreach (var attribute in symbol.GetAttributes())
        {
            for (var type = attribute.AttributeClass; type is not null; type = type.BaseType)
            {
                if (type.OriginalDefinition.ToDisplayString() == fullName)
                {
                    return true;
                }
            }
        }

        return false;
    }

    private static IMethodSymbol RootDefinition(IMethodSymbol method)
    {
        var root = method.OriginalDefinition;
        while (root.OverriddenMethod is { } next)
        {
            root = next.OriginalDefinition;
        }

        return root;
    }

    private static bool IsAction(IMethodSymbol method, IMethodSymbol definition, ControllerRouteContext context, RouteBasis basis)
    {
        if (method.DeclaredAccessibility != Accessibility.Public || method.IsStatic || method.IsAbstract || method.IsGenericMethod)
        {
            return false;
        }

        var root = RootDefinition(definition);
        if (root.ContainingType.SpecialType == SpecialType.System_Object)
        {
            return false;
        }

        if (definition.ContainingType.DeclaringSyntaxReferences.Length > 0 &&
            context.EntryByTree.TryGetValue(definition.ContainingType.DeclaringSyntaxReferences[0].SyntaxTree, out var entry))
        {
            var compilation = context.ModelFor(entry).Compilation;
            var disposable = compilation.GetSpecialType(SpecialType.System_IDisposable);
            var dispose = disposable.GetMembers("Dispose").FirstOrDefault();
            if (dispose is not null &&
                SymbolEqualityComparer.Default.Equals(root.ContainingType.FindImplementationForInterfaceMember(dispose), root))
            {
                return false;
            }
        }

        // [NonAction] is inherited: the method or any method it overrides.
        for (var current = definition; current is not null; current = current.OverriddenMethod?.OriginalDefinition)
        {
            if (FindMvcAttribute(SourceAttributes(current, context), "NonAction", NonActionAttributeType, basis, out _) is not null ||
                (current.DeclaringSyntaxReferences.Length == 0 && HasAttributeOfType(current, NonActionAttributeType)))
            {
                return false;
            }
        }

        return true;
    }

    /** True when the action is attribute routed (at least one endpoint was emitted or deliberately skipped). */
    private static bool EmitActionRoutes(
        SourceEntry controllerEntry,
        INamedTypeSymbol controller,
        IMethodSymbol action,
        List<RouteSelector> controllerSelectors,
        string controllerName,
        string? area,
        bool hasArea,
        RouteBasis controllerBasis,
        RouteBasis scanBasis,
        ControllerRouteContext context)
    {
        var definition = action.OriginalDefinition;
        var basis = controllerBasis.Copy();
        basis.HeuristicNames.AddRange(scanBasis.HeuristicNames);

        // CreateActionModel: the route attributes are the method's own, else those of its root definition
        // (`GetBaseDefinition`, not the nearest overridden method). [ActionName] and gating walk the whole chain.
        var rootDefinition = RootDefinition(definition);
        var ownRoutes = new List<RouteAttr>();
        var rootRoutes = new List<RouteAttr>();
        var actionName = definition.Name;
        string? declaredActionName = null;
        var actionNameUnknown = false;
        for (var current = definition; current is not null; current = current.OverriddenMethod?.OriginalDefinition)
        {
            var sites = SourceAttributes(current, context).ToList();
            foreach (var reference in current.DeclaringSyntaxReferences)
            {
                if (context.EntryByTree.TryGetValue(reference.SyntaxTree, out var declEntry) &&
                    (declEntry.PathUncertain || IsDeclarationConfigurationDependent(declEntry, reference.GetSyntax())))
                {
                    basis.Gated = true;
                }
            }

            if (declaredActionName is null && !actionNameUnknown &&
                FindMvcAttribute(sites, "ActionName", ActionNameAttributeType, basis, out var nameExact) is { } nameSite)
            {
                declaredActionName = nameExact ? ConstantStringArgument(nameSite) : null;
                actionNameUnknown = declaredActionName is null;
            }

            if (SymbolEqualityComparer.Default.Equals(current, definition))
            {
                ownRoutes = sites.Select(s => ClassifyRouteAttribute(s.Node, s.Entry, s.Model)).OfType<RouteAttr>().ToList();
            }

            if (SymbolEqualityComparer.Default.Equals(current, rootDefinition))
            {
                rootRoutes = sites.Select(s => ClassifyRouteAttribute(s.Node, s.Entry, s.Model)).OfType<RouteAttr>().ToList();
            }
        }

        var actionRoutes = ownRoutes.Count > 0 ? ownRoutes : rootRoutes;

        var asyncSuffixUnreadable = false;
        if (!actionNameUnknown)
        {
            // CanonicalizeActionName: the Async suffix is dropped only while MvcOptions.SuppressAsyncSuffixInActionNames is true (the default).
            var endsWithAsync = definition.Name.EndsWith("Async", StringComparison.Ordinal);
            asyncSuffixUnreadable = declaredActionName is null && endsWithAsync && context.Mvc.AsyncSuffix == AsyncSuffixMode.Unreadable;
            actionName = declaredActionName ?? (endsWithAsync && context.Mvc.AsyncSuffix == AsyncSuffixMode.Strip
                ? definition.Name.Substring(0, definition.Name.Length - "Async".Length)
                : definition.Name);
        }

        if (actionRoutes.Any(a => a.Kind == RouteAttrKind.Unknown))
        {
            context.Assembler.AddWarning(
                $"Controller route not modeled: {MemberQualifiedName(QualifiedTypeName(definition.ContainingType), definition.Name)} — a route attribute whose template cannot be read statically (a derived or user-defined IRouteTemplateProvider, or a non-constant template)");
            return true;
        }

        if (basis.Gated)
        {
            // An endpoint node has no resolution to cap: a route whose declaration stands in a conditional-compilation
            // region exists in some build configurations only, so none is emitted.
            context.Assembler.AddWarning(
                $"Controller route not modeled: {MemberQualifiedName(QualifiedTypeName(definition.ContainingType), definition.Name)} — the controller or the action is declared in a conditional-compilation region (#if) or in a file the project may not compile (an unevaluated Compile Remove), so its route depends on the build configuration");
            return true;
        }

        basis.HeuristicNames.AddRange(actionRoutes.Where(a => !a.Semantic).Select(a => a.SimpleName));
        var handler = RegistryLookupPlain(context.Registry, definition);
        var routed = false;
        foreach (var selector in CreateSelectors(actionRoutes))
        {
            var routeTemplate = selector.Route?.Template;
            var combos = new List<(RouteAttr? ControllerRoute, IReadOnlyList<string> Verbs)>();
            if (selector.Route is not null && IsOverridePattern(routeTemplate))
            {
                combos.Add((null, selector.Verbs));
            }
            else if (controllerSelectors.Count > 0)
            {
                combos.AddRange(controllerSelectors.Select(c =>
                    (c.Route, (IReadOnlyList<string>)(selector.Verbs.Count > 0 ? selector.Verbs : c.Verbs))));
            }
            else
            {
                combos.Add((null, selector.Verbs));
            }

            foreach (var (controllerRoute, verbs) in combos)
            {
                var template = CombineRouteTemplates(controllerRoute?.Template, routeTemplate);
                if (template is null)
                {
                    continue; // not attribute routed (convention routing)
                }

                routed = true;
                var replaced = actionNameUnknown ? null : ReplaceRouteTokens(template, token => token.ToLowerInvariant() switch
                {
                    "action" => asyncSuffixUnreadable ? null : actionName,
                    "controller" => controllerName,
                    "area" when hasArea => area,
                    _ => null,
                });
                if (replaced is null)
                {
                    var why = asyncSuffixUnreadable && template.Contains("[action", StringComparison.OrdinalIgnoreCase)
                        ? $"the [action] token of '{CapText(template)}' depends on MvcOptions.SuppressAsyncSuffixInActionNames, which cannot be read ({context.Mvc.AsyncSuffixReason})"
                        : $"the template '{CapText(template)}' has a token the worker cannot resolve (only [controller], [action] and a constant [Area] are modelled)";
                    context.Assembler.AddWarning(
                        $"Controller route not modeled: {MemberQualifiedName(QualifiedTypeName(definition.ContainingType), definition.Name)} — {why}");
                    continue;
                }

                if (replaced.Contains("//", StringComparison.Ordinal))
                {
                    context.Assembler.AddWarning(
                        $"Controller route not modeled: {MemberQualifiedName(QualifiedTypeName(definition.ContainingType), definition.Name)} — the template '{CapText(replaced)}' has consecutive '/' separators; the framework rejects it at startup");
                    continue;
                }

                if (handler is null)
                {
                    context.Assembler.AddWarning(
                        $"ROUTES_TO unresolved: {MemberQualifiedName(QualifiedTypeName(definition.ContainingType), definition.Name)} action is not in the symbol registry");
                    continue;
                }

                // The evidence points at the attribute the reader looks for: the selector's own route attribute, else the action's
                // (silent) verb attribute, else the class-level route.
                var anchorAttribute = selector.Route ?? actionRoutes.FirstOrDefault() ?? controllerRoute;
                foreach (var mount in context.Mounts)
                {
                    var path = mount.Prefix is null ? "/" + replaced : "/" + CombineGroupPatterns(mount.Prefix, replaced).TrimStart('/');
                    if (path.Contains("//", StringComparison.Ordinal))
                    {
                        context.Assembler.AddWarning(
                            $"Controller route not modeled: {MemberQualifiedName(QualifiedTypeName(definition.ContainingType), definition.Name)} — the path '{CapText(path)}' has consecutive '/' separators; the framework rejects it at startup");
                        continue;
                    }

                    foreach (var verb in verbs.Count == 0 ? ["*"] : verbs)
                    {
                        EmitControllerEndpoint(controllerEntry, controller, definition, handler, verb, path,
                            anchorAttribute, basis, mount, context);
                    }
                }
            }
        }

        return routed;
    }

    private static void EmitControllerEndpoint(
        SourceEntry controllerEntry,
        INamedTypeSymbol controller,
        IMethodSymbol definition,
        NodeRecord handler,
        string verb,
        string path,
        RouteAttr? anchor,
        RouteBasis basis,
        ControllerMountPlan mount,
        ControllerRouteContext context)
    {
        SourceEntry anchorEntry = anchor?.Entry ?? controllerEntry;
        SyntaxNode? anchorNode = anchor?.Node;
        if (anchorNode is null)
        {
            var reference = definition.DeclaringSyntaxReferences.FirstOrDefault();
            if (reference is not null && context.EntryByTree.TryGetValue(reference.SyntaxTree, out var methodEntry))
            {
                (anchorEntry, anchorNode) = (methodEntry, reference.GetSyntax());
            }
        }

        if (anchorNode is null)
        {
            return;
        }

        var assembler = context.Assembler;
        var cappedPath = CapText(path);
        var endpoint = WithDeclarationSpan(
            assembler.EnsureNode(
                "Endpoint",
                CapText($"{verb} {cappedPath}"),
                anchorEntry.RelativePath,
                new Dictionary<string, object> { ["method"] = verb, ["path"] = cappedPath, ["framework"] = AspNetCoreFrameworkLabel }),
            anchorEntry,
            anchorNode);

        var reasons = new List<string>();
        var candidates = new List<string>();
        if (basis.HeuristicNames.Count > 0)
        {
            candidates.AddRange(basis.HeuristicNames.Distinct());
            reasons.Add("ASP.NET Core attribute types could not be resolved to the Microsoft.AspNetCore.Mvc namespace by the semantic model; the known-name rule was applied (heuristic).");
        }

        if (definition.ContainingType.IsGenericType)
        {
            candidates.Add(handler.Node.QualifiedName);
            reasons.Add($"The action is declared in the generic base class {CapText(definition.ContainingType.ToDisplayString())}: the endpoint belongs to the controller's closed base type, which has no node of its own.");
        }

        if (mount.Reason is not null)
        {
            candidates.Add(handler.Node.QualifiedName);
            reasons.Add(mount.Reason);
        }

        if (basis.OpaqueBase is not null)
        {
            candidates.Add(handler.Node.QualifiedName);
            reasons.Add($"Route attributes and actions inherited from outside the analysed sources are not visible: {basis.OpaqueBase}.");
        }

        var resolution = reasons.Count == 0 ? "verified" : "heuristic";
        AmbiguityOut? ambiguity = reasons.Count == 0
            ? null
            : new AmbiguityOut
            {
                Candidates = candidates.Distinct().Take(MaxAmbiguityCandidates).Select(CapText).ToList(),
                Reason = string.Join(" ", reasons.Distinct()),
            };
        var basisText = reasons.Count == 0
            ? "attribute types resolved to the Microsoft.AspNetCore.Mvc namespace by the semantic model"
            : "known-name rule or an opaque base class";

        assembler.AddEdge("ROUTES_TO", endpoint, handler, resolution,
            SpanEvidence(anchorEntry, anchorNode, "route-attribute",
                $"ROUTES_TO: controller route registration '{verb} {cappedPath}' of {QualifiedTypeName(controller)} ({basisText}) was resolved to action {handler.Node.QualifiedName}."),
            ambiguity);
    }
}
