using System.Globalization;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* What the application does to MVC before its controllers are routed */
    /* Source: dotnet/aspnetcore v10.0.15 Mvc.Core                         */
    /*   MvcOptions.Conventions (ApplicationModelConventions.ApplyConventions), */
    /*   MvcOptions.SuppressAsyncSuffixInActionNames                       */
    /*     (DefaultApplicationModelProvider.CanonicalizeActionName),       */
    /*   ControllerEndpointRouteBuilderExtensions (MapControllers family). */
    /* ------------------------------------------------------------------ */

    private const string MvcOptionsType = $"{AspNetMvcNamespace}.MvcOptions";
    private const string ControllerRouteExtensions = "Microsoft.AspNetCore.Builder.ControllerEndpointRouteBuilderExtensions";
    private const string ApplicationModelsNamespace = $"{AspNetMvcNamespace}.ApplicationModels";

    private static readonly HashSet<string> ControllerMapNames = new(StringComparer.Ordinal)
    {
        "MapControllers", "MapControllerRoute", "MapDefaultControllerRoute", "MapAreaControllerRoute",
    };

    private static readonly string[] ConventionInterfaces =
    {
        $"{ApplicationModelsNamespace}.IApplicationModelConvention",
        $"{ApplicationModelsNamespace}.IControllerModelConvention",
        $"{ApplicationModelsNamespace}.IActionModelConvention",
        $"{ApplicationModelsNamespace}.IParameterModelConvention",
    };

    /** `MvcOptions.SuppressAsyncSuffixInActionNames`: `true` by default; `Unreadable` when its value cannot be read statically. */
    private enum AsyncSuffixMode { Strip, Keep, Unreadable }

    /** The MVC settings found in the analysis set, read once before the controllers are routed. */
    private sealed class MvcConfiguration
    {
        /** One line per use of `MvcOptions.Conventions` (or a model convention attribute / provider): where and what. */
        public List<string> Conventions { get; } = new();

        public AsyncSuffixMode AsyncSuffix { get; set; } = AsyncSuffixMode.Strip;

        /** Why the value is unreadable, when it is. */
        public string? AsyncSuffixReason { get; set; }

        /** A `WebApplication.CreateBuilder(...)` call and a `Run`/`RunAsync` of the application exist: the set is a web application. */
        public bool HasWebApplicationEntryPoint { get; set; }

        public bool CreatesBuilder { get; set; }
        public bool RunsApplication { get; set; }

        /** Owning projects that build a host (`WebApplication`, `WebHost`, `Host` builders) / that run one: an application is a project in both. */
        public HashSet<string> HostBuilderProjects { get; } = new(StringComparer.Ordinal);
        public HashSet<string> HostRunProjects { get; } = new(StringComparer.Ordinal);

        /** Some file of the set writes `MvcOptions.SuppressAsyncSuffixInActionNames` (the option is per application; the analysis folds the writes of the set into one value). */
        public bool WritesAsyncSuffix { get; set; }

        /** The values assigned to the option, as read: null for a value that is not a constant. */
        public List<bool?> AsyncValues { get; } = new();
    }

    /**
     * Records one `MapControllers` / `MapControllerRoute` / `MapDefaultControllerRoute` / `MapAreaControllerRoute`
     * call. The receiver's route group prefix is joined in FinishMinimalApiRoutes. A method of the same name that
     * Roslyn does not bind to ASP.NET Core's own extension methods maps nothing.
     */
    private static void TryControllerMap(CallContext context, InvocationExpressionSyntax invocation, string name)
    {
        var info = context.Model.GetSymbolInfo(invocation.Expression);
        var methods = (info.Symbol is null ? info.CandidateSymbols : [info.Symbol]).OfType<IMethodSymbol>().ToList();
        var semantic = methods.Any(method => method.ContainingType.ToDisplayString() == ControllerRouteExtensions);
        if (methods.Count > 0 && !semantic)
        {
            return;
        }

        var receiver = invocation.Expression is MemberAccessExpressionSyntax access ? access.Expression : null;
        var prefix = receiver is null ? new UnreadablePrefix("the call has no receiver") : EvaluateGroupPrefix(context.Model, receiver, 0, context.Registry);
        var runtimeConditional = IsRuntimeConditional(context.Model, invocation);
        context.Registry.MinimalRoutes.Registrations.Add(new RouteRegistration(
            context.Entry,
            invocation,
            name,
            Array.Empty<string>(),
            string.Empty,
            null,
            semantic,
            context.Entry.PathUncertain || IsConfigurationDependent(context.Entry, invocation) || runtimeConditional,
            prefix,
            IsControllerMap: true,
            RuntimeConditional: runtimeConditional,
            Container: ContainingMethod(context.Model, invocation)));
    }

    private static string Where(SourceEntry entry, SyntaxNode node) =>
        $"{entry.RelativePath}:{(entry.Tree.GetLineSpan(node.Span).StartLinePosition.Line + 1).ToString(CultureInfo.InvariantCulture)}";

    /** True when the member name binds to `MvcOptions.<name>`, or does not bind at all (unresolved references). */
    private static bool IsMvcOptionsMember(SemanticModel model, SyntaxNode name)
    {
        var info = model.GetSymbolInfo(name);
        if (info.Symbol is { } symbol)
        {
            return symbol is IPropertySymbol property && property.ContainingType.ToDisplayString() == MvcOptionsType;
        }

        if (info.CandidateSymbols.Length > 0)
        {
            return info.CandidateSymbols.OfType<IPropertySymbol>().Any(p => p.ContainingType.ToDisplayString() == MvcOptionsType);
        }

        // Unresolved: only when the receiver's type is unknown too (a member of an unresolved options type).
        var receiver = (name.Parent as MemberAccessExpressionSyntax)?.Expression;
        return receiver is not null && model.GetTypeInfo(receiver).Type is null or { TypeKind: TypeKind.Error };
    }

    /** Is the assignment executed unconditionally whenever its enclosing lambda or method runs? */
    private static bool IsUnconditional(SyntaxNode assignment)
    {
        for (var node = assignment.Parent; node is not null; node = node.Parent)
        {
            switch (node)
            {
                case ExpressionStatementSyntax or BlockSyntax or ArrowExpressionClauseSyntax or ParenthesizedExpressionSyntax:
                    continue;
                case AnonymousFunctionExpressionSyntax or BaseMethodDeclarationSyntax or LocalFunctionStatementSyntax:
                    return true;
                default:
                    return false;
            }
        }

        return false;
    }

    /**
     * Reads the MVC settings the controllers' routes depend on, in every file of the analysis set.
     * A cheap syntactic filter selects the nodes; the semantic model decides what they are.
     */
    private static MvcConfiguration ScanMvcConfiguration(IReadOnlyList<SourceEntry> entries, Func<SourceEntry, SemanticModel> modelFor, Action<SourceEntry, Action> isolated, IReadOnlySet<string>? testProjectPaths = null)
    {
        var result = new MvcConfiguration();
        foreach (var entry in entries)
        {
            if (testProjectPaths is not null && entry.OwnerPath is { } ownerPath && testProjectPaths.Contains(ownerPath))
            {
                continue;
            }
            var text = entry.Tree.GetText().ToString();
            var mentions = text.Contains("Conventions", StringComparison.Ordinal) ||
                           text.Contains("SuppressAsyncSuffixInActionNames", StringComparison.Ordinal) ||
                           text.Contains("CreateBuilder", StringComparison.Ordinal) ||
                           text.Contains("CreateSlimBuilder", StringComparison.Ordinal) ||
                           text.Contains("CreateEmptyBuilder", StringComparison.Ordinal) ||
                           text.Contains("CreateDefaultBuilder", StringComparison.Ordinal) ||
                           text.Contains("CreateApplicationBuilder", StringComparison.Ordinal) ||
                           text.Contains("Configure<", StringComparison.Ordinal) ||
                           text.Contains("Run(", StringComparison.Ordinal) ||
                           text.Contains("RunAsync(", StringComparison.Ordinal) ||
                           text.Contains("ModelConvention", StringComparison.Ordinal) ||
                           text.Contains("IApplicationModelProvider", StringComparison.Ordinal);
            if (!mentions)
            {
                continue;
            }

            isolated(entry, () => ScanMvcConfigurationFile(entry, modelFor(entry), result));
        }

        if (result.AsyncValues.Count > 0 && result.AsyncSuffix != AsyncSuffixMode.Unreadable)
        {
            if (result.AsyncValues.Any(v => v is null))
            {
                result.AsyncSuffix = AsyncSuffixMode.Unreadable;
                result.AsyncSuffixReason ??= "a value assigned to it is not a constant";
            }
            else if (result.AsyncValues.Distinct().Count() > 1)
            {
                result.AsyncSuffix = AsyncSuffixMode.Unreadable;
                result.AsyncSuffixReason ??= "it is assigned different values (the last registered configuration wins)";
            }
            else
            {
                result.AsyncSuffix = result.AsyncValues[0] == true ? AsyncSuffixMode.Strip : AsyncSuffixMode.Keep;
            }
        }

        result.HasWebApplicationEntryPoint = result.CreatesBuilder && result.RunsApplication;
        return result;
    }

    private static void ScanMvcConfigurationFile(SourceEntry entry, SemanticModel model, MvcConfiguration result)
    {
        foreach (var node in entry.Tree.GetRoot().DescendantNodes())
        {
            switch (node)
            {
                case IdentifierNameSyntax { Identifier.ValueText: "Conventions" } identifier when IsMvcOptionsMember(model, identifier):
                    result.Conventions.Add($"{Where(entry, identifier)} {CapText(identifier.Parent?.ToString() ?? identifier.ToString())}");
                    break;

                case AssignmentExpressionSyntax assignment when AssignedName(assignment.Left) is { } assigned &&
                                                                  assigned.Identifier.ValueText == "SuppressAsyncSuffixInActionNames" &&
                                                                  IsMvcOptionsMember(model, assigned):
                {
                    var value = assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) && IsUnconditional(assignment) &&
                                !IsConfigurationDependent(entry, assignment)
                        ? model.GetConstantValue(assignment.Right)
                        : default;
                    result.AsyncValues.Add(value.HasValue && value.Value is bool flag ? flag : null);
                    result.WritesAsyncSuffix = true;
                    break;
                }

                case ClassDeclarationSyntax or RecordDeclarationSyntax:
                    if (model.GetDeclaredSymbol(node) is INamedTypeSymbol type && IsModelConventionOrProvider(type))
                    {
                        result.Conventions.Add($"{Where(entry, node)} the type {CapText(type.ToDisplayString())} is an MVC application model convention or provider");
                    }

                    break;

                case InvocationExpressionSyntax invocation:
                    ScanInvocation(entry, model, invocation, result);
                    break;
            }
        }
    }

    private static SimpleNameSyntax? AssignedName(ExpressionSyntax left) => left switch
    {
        MemberAccessExpressionSyntax access => access.Name,
        IdentifierNameSyntax identifier => identifier,
        _ => null,
    };

    /** An attribute that is a model convention (applied by the framework wherever it stands), or an `IApplicationModelProvider`. */
    private static bool IsModelConventionOrProvider(INamedTypeSymbol type)
    {
        if (type.AllInterfaces.Any(i => i.ToDisplayString() == $"{ApplicationModelsNamespace}.IApplicationModelProvider"))
        {
            return true;
        }

        var isAttribute = false;
        for (var current = type.BaseType; current is not null; current = current.BaseType)
        {
            if (current.ToDisplayString() == "System.Attribute")
            {
                isAttribute = true;
            }
        }

        return isAttribute && type.AllInterfaces.Any(i => ConventionInterfaces.Contains(i.ToDisplayString()));
    }

    private static void ScanInvocation(SourceEntry entry, SemanticModel model, InvocationExpressionSyntax invocation, MvcConfiguration result)
    {
        var name = invocation.Expression switch
        {
            MemberAccessExpressionSyntax access => access.Name.Identifier.ValueText,
            IdentifierNameSyntax identifier => identifier.Identifier.ValueText,
            GenericNameSyntax generic => generic.Identifier.ValueText,
            _ => null,
        };
        if (name is null)
        {
            return;
        }

        switch (name)
        {
            case "CreateBuilder" or "CreateSlimBuilder" or "CreateEmptyBuilder" or "CreateDefaultBuilder" or "CreateApplicationBuilder":
                if (model.GetSymbolInfo(invocation).Symbol is IMethodSymbol builder)
                {
                    var builderType = builder.ContainingType.ToDisplayString();
                    if (builderType == WebApplicationType && name is "CreateBuilder" or "CreateSlimBuilder" or "CreateEmptyBuilder")
                    {
                        result.CreatesBuilder = true;
                    }

                    if (builderType is WebApplicationType or "Microsoft.AspNetCore.WebHost" or "Microsoft.Extensions.Hosting.Host")
                    {
                        result.HostBuilderProjects.Add(entry.OwnerPath ?? string.Empty);
                    }
                }

                break;
            case "Run" or "RunAsync":
                if (invocation.Expression is MemberAccessExpressionSyntax run &&
                    model.GetTypeInfo(run.Expression).Type is { } receiverType)
                {
                    if (receiverType.ToDisplayString() == WebApplicationType)
                    {
                        result.RunsApplication = true;
                    }

                    if (receiverType.ToDisplayString() is WebApplicationType or "Microsoft.AspNetCore.Hosting.IWebHost" or "Microsoft.Extensions.Hosting.IHost" ||
                        receiverType.AllInterfaces.Any(i => i.ToDisplayString() is "Microsoft.AspNetCore.Hosting.IWebHost" or "Microsoft.Extensions.Hosting.IHost"))
                    {
                        result.HostRunProjects.Add(entry.OwnerPath ?? string.Empty);
                    }
                }

                break;
            case "Configure" or "PostConfigure":
                // `Configure<MvcOptions>(configuration)`: the options are bound from configuration by property name.
                if (model.GetSymbolInfo(invocation).Symbol is IMethodSymbol { TypeArguments.Length: > 0 } configure &&
                    configure.TypeArguments.Any(a => a.ToDisplayString() == MvcOptionsType) &&
                    invocation.ArgumentList.Arguments.Any(a => a.Expression is not AnonymousFunctionExpressionSyntax &&
                        model.GetTypeInfo(a.Expression).Type?.ToDisplayString().StartsWith("Microsoft.Extensions.Configuration.", StringComparison.Ordinal) == true))
                {
                    result.AsyncSuffix = AsyncSuffixMode.Unreadable;
                    result.AsyncSuffixReason = $"MvcOptions is bound from configuration at {Where(entry, invocation)}";
                }

                break;
        }
    }
}
