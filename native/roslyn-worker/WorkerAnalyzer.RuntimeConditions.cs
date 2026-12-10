using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* Run-time conditions, removed calls, files the project may not compile */
    /* ------------------------------------------------------------------ */

    private const string RemovedPartialReason =
        "The call invokes a partial method with no implementing declaration in the analysed sources: the compiler removes the invocation and its arguments (C# standard 15.6.9). The worker runs no source generator, so an implementing part may exist in generated code.";

    private const string ConditionalMethodReason =
        "The call invokes a [Conditional] method none of whose symbols is defined in every build configuration: the compiler omits the call, and its arguments, in a build that does not define one (C# standard 22.5.3.2).";

    private const string PathUncertainReason =
        "The fact stands in a file the project may not compile (an unevaluated Compile Remove): it exists only if the build includes the file.";

    private static AmbiguityOut ReasonAmbiguity(string reason, params string[] candidates) => new()
    {
        Candidates = candidates.Take(MaxAmbiguityCandidates).Select(CapText).ToList(),
        Reason = reason,
    };

    /**
     * Does the registration at `site` run only under a run-time condition? The ancestors up to the enclosing
     * method, local function or compilation unit are walked (a lambda is passed through: `if (x) app.UseEndpoints(e => ...)`
     * is conditional). True for an `if` or `else` branch, a `?:` arm, a switch section or arm, a `catch`, the right
     * operand of `&&`, `||` and `??`, and a `?.` access. A condition that is a compile-time constant keeps the branch it
     * selects and drops the other one.
     */
    private static bool IsRuntimeConditional(SemanticModel model, SyntaxNode site)
    {
        var child = site;
        for (var node = site.Parent; node is not null; child = node, node = node.Parent)
        {
            switch (node)
            {
                case BaseMethodDeclarationSyntax or LocalFunctionStatementSyntax or AccessorDeclarationSyntax:
                    return false;
                case IfStatementSyntax ifStatement when child != ifStatement.Condition:
                    if (!TakenBranch(model, ifStatement.Condition, child == ifStatement.Statement))
                    {
                        return true;
                    }

                    break;
                case ConditionalExpressionSyntax conditional when child != conditional.Condition:
                    if (!TakenBranch(model, conditional.Condition, child == conditional.WhenTrue))
                    {
                        return true;
                    }

                    break;
                case SwitchSectionSyntax or SwitchExpressionArmSyntax or CatchClauseSyntax:
                    return true;
                case ConditionalAccessExpressionSyntax access when child == access.WhenNotNull:
                    return true;
                case BinaryExpressionSyntax binary when child == binary.Right &&
                    binary.Kind() is SyntaxKind.LogicalAndExpression or SyntaxKind.LogicalOrExpression or SyntaxKind.CoalesceExpression:
                {
                    var left = model.GetConstantValue(binary.Left);
                    var constantLeft = left.HasValue && left.Value is bool leftValue ? (bool?)leftValue : null;
                    var alwaysRuns = (constantLeft == true && binary.IsKind(SyntaxKind.LogicalAndExpression)) ||
                        (constantLeft == false && binary.IsKind(SyntaxKind.LogicalOrExpression));
                    if (!alwaysRuns)
                    {
                        return true;
                    }

                    break;
                }
            }
        }

        return false;
    }

    /** True when the branch (`inThen`) is certainly taken, or when the condition is not a constant: false then means the branch is conditional. */
    private static bool TakenBranch(SemanticModel model, ExpressionSyntax condition, bool inThen)
    {
        var value = model.GetConstantValue(condition);
        return value.HasValue && value.Value is bool constant && constant == inThen;
    }

    /** The method or local function declaration (not an accessor) that holds `node`; lambdas are passed through. */
    private static IMethodSymbol? ContainingMethod(SemanticModel model, SyntaxNode node)
    {
        foreach (var ancestor in node.Ancestors())
        {
            if (ancestor is AccessorDeclarationSyntax or BaseTypeDeclarationSyntax)
            {
                return null;
            }

            if (ancestor is LocalFunctionStatementSyntax localFunction)
            {
                return model.GetDeclaredSymbol(localFunction)?.OriginalDefinition;
            }

            if (ancestor is MethodDeclarationSyntax method)
            {
                return model.GetDeclaredSymbol(method)?.OriginalDefinition;
            }
        }

        return null;
    }

    private static void RecordInvocation(CallContext context, IMethodSymbol definition, InvocationExpressionSyntax invocation)
    {
        var sites = context.Registry.MinimalRoutes.Invocations;
        if (!sites.TryGetValue(definition, out var list))
        {
            sites[definition] = list = new List<(InvocationExpressionSyntax, SemanticModel)>();
        }

        list.Add((invocation, context.Model));
    }

    /**
     * A method that a registration stands in runs only when some call reaches it. When the analysed sources call it,
     * and every call runs under a run-time condition (or stands in a method whose own calls all do), the registration
     * is not proven. A method nothing calls (a framework hook such as `Startup.Configure`) is not capped.
     */
    private static bool AllCallsConditional(MinimalRouteScope scope, IMethodSymbol method, int depth)
    {
        if (depth > 4 || !scope.Invocations.TryGetValue(method, out var sites) || sites.Count == 0)
        {
            return false;
        }

        foreach (var (site, model) in sites)
        {
            if (IsRuntimeConditional(model, site))
            {
                continue;
            }

            var caller = ContainingMethod(model, site);
            if (caller is null || SymbolEqualityComparer.Default.Equals(caller, method) || !AllCallsConditional(scope, caller, depth + 1))
            {
                return false;
            }
        }

        return true;
    }

    /**
     * Why a call does not exist in every build: the target is a partial method with no implementing declaration, or a
     * `[Conditional]` method none of whose symbols is defined everywhere. The call's own target and the targets of the
     * invocations whose argument list holds the call are checked (the compiler removes the arguments too).
     */
    private static string? RemovedCallReason(SemanticModel model, InvocationExpressionSyntax invocation)
    {
        SyntaxNode child = invocation;
        for (SyntaxNode? node = invocation; node is not null; child = node, node = node.Parent)
        {
            if (node is BaseMethodDeclarationSyntax or LocalFunctionStatementSyntax or BaseTypeDeclarationSyntax)
            {
                break;
            }

            if (node is not InvocationExpressionSyntax candidate || (!ReferenceEquals(node, invocation) && child != candidate.ArgumentList))
            {
                continue;
            }

            if (model.GetSymbolInfo(candidate).Symbol is not IMethodSymbol method)
            {
                continue;
            }

            if (method is { IsPartialDefinition: true, PartialImplementationPart: null } && IsRemovablePartial(method))
            {
                return RemovedPartialReason;
            }

            if (IsConditionalOmittable(method, invocation.SyntaxTree))
            {
                return ConditionalMethodReason;
            }
        }

        return null;
    }

    private static readonly HashSet<string> ImplementingGeneratorAttributes = new(StringComparer.Ordinal)
    {
        "Microsoft.Extensions.Logging.LoggerMessageAttribute",
        "System.Runtime.InteropServices.JavaScript.JSImportAttribute",
    };

    /**
     * A partial method the compiler removes when nothing implements it (C# standard 15.6.9): returns void, has no out
     * parameter and no access or other modifier. One with a modifier (`private static partial Regex Lower();` of a
     * source generator) must have an implementation, so its call is real.
     */
    private static bool IsRemovablePartial(IMethodSymbol method)
    {
        if (!method.ReturnsVoid || method.Parameters.Any(p => p.RefKind == RefKind.Out))
        {
            return false;
        }

        // A source generator implements the partial methods that carry its attribute, whatever their modifiers.
        if (method.GetAttributes().Any(a => ImplementingGeneratorAttributes.Contains(a.AttributeClass?.ToDisplayString() ?? string.Empty)))
        {
            return false;
        }

        var blocking = new[]
        {
            SyntaxKind.PublicKeyword, SyntaxKind.PrivateKeyword, SyntaxKind.ProtectedKeyword, SyntaxKind.InternalKeyword,
            SyntaxKind.VirtualKeyword, SyntaxKind.OverrideKeyword, SyntaxKind.SealedKeyword, SyntaxKind.NewKeyword, SyntaxKind.ExternKeyword,
        };
        return method.DeclaringSyntaxReferences.All(reference =>
            reference.GetSyntax() is MethodDeclarationSyntax declaration && !declaration.Modifiers.Any(m => blocking.Contains(m.Kind())));
    }

    /** `[Conditional("A")]` with no symbol defined in every configuration: only DEBUG is known to differ, plus names the project does not define. */
    private static bool IsConditionalOmittable(IMethodSymbol method, SyntaxTree tree)
    {
        var symbols = method.OriginalDefinition.GetAttributes()
            .Where(a => a.AttributeClass?.ToDisplayString() == "System.Diagnostics.ConditionalAttribute")
            .Select(a => a.ConstructorArguments.Length == 1 ? a.ConstructorArguments[0].Value as string : null)
            .Where(s => s is not null)
            .Select(s => s!)
            .ToList();
        if (symbols.Count == 0)
        {
            return false;
        }

        var defined = tree.Options.PreprocessorSymbolNames.ToHashSet(StringComparer.Ordinal);
        var everywhere = symbols.Any(s => defined.Contains(s) && s != "DEBUG") || FileDefines(tree).Overlaps(symbols);
        return !everywhere;
    }

    private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<SyntaxTree, HashSet<string>> DefineCache = new();

    /**
     * The names a file `#define`s in every configuration, computed once per tree: the active `#define` directives that
     * stand outside every `#if` region (one inside a region defines its symbol in some configurations only).
     */
    private static HashSet<string> FileDefines(SyntaxTree tree) => DefineCache.GetValue(tree, static t =>
    {
        var names = new HashSet<string>(StringComparer.Ordinal);
        var depth = 0;
        foreach (var trivia in t.GetRoot().DescendantTrivia(descendIntoTrivia: false))
        {
            switch (trivia.IsDirective ? trivia.GetStructure() : null)
            {
                case IfDirectiveTriviaSyntax:
                    depth++;
                    break;
                case EndIfDirectiveTriviaSyntax:
                    depth--;
                    break;
                case DefineDirectiveTriviaSyntax { IsActive: true } define when depth == 0:
                    names.Add(define.Name.ValueText);
                    break;
            }
        }

        return names;
    });
}
