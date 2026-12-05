using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* Cyclomatic complexity (WP9c): attributes.cyclomatic                 */
    /* ------------------------------------------------------------------ */

    /** Documented cap of the metric: a value above it is reported as 100000, without a diagnostic. */
    private const int MaxCyclomatic = 100_000;

    /**
     * Work budget per declaration: visited syntax nodes. A file is at most
     * 2,000,000 bytes and a syntax node spans at least one byte, so a valid file
     * cannot reach it; it bounds the walk should a tree ever break that
     * assumption. Exceeding it reports the cap.
     */
    private const int MaxComplexityNodes = 4_000_000;

    /** The node kinds that carry `attributes.cyclomatic` (declarations with a body). */
    private static bool CarriesCyclomatic(string kind) => kind is "Function" or "Method" or "Test";

    /**
     * Writes `attributes.cyclomatic` on every admitted Function / Method / Test
     * node that has a declaration with a body. The bodies of a Method / Test node
     * are one unit (overloads, partial parts, accessors, instance + static
     * constructors): 1 + D summed over all of them, D being the decision points
     * inside one body. The bodies of a Function node (a local function, keyed
     * `<Type>.<name>` without its host method) only share the node by naming:
     * the maximum of their own 1 + D, so twenty trivial `Helper` locals of one
     * type do not add up to a hotspot. Neither depends on the visit order. A node
     * whose declarations have no body (interface, abstract, extern, partial
     * definition, auto-property) gets no key.
     *
     * A local function that is a node of its own (a top-level local function, or
     * a local function a resolved call targets: the call phase derived its
     * Function node) is not entered by the walk of its host; lambdas, anonymous
     * methods and local functions without a node count toward the host. Runs after
     * the call phase, so every such node already exists.
     */
    private static void AttachCyclomatic(GraphAssembler assembler)
    {
        var nodes = assembler.Records.Where(record => record.Declarations.Count > 0).ToList();
        var separateLocalFunctions = new HashSet<SyntaxNode>();
        foreach (var record in nodes)
        {
            foreach (var declaration in record.Declarations)
            {
                if (declaration is LocalFunctionStatementSyntax)
                {
                    separateLocalFunctions.Add(declaration);
                }
            }
        }

        foreach (var record in nodes)
        {
            var unrelatedBodies = record.Node.Kind == "Function";
            int? value = null;
            foreach (var declaration in record.Declarations)
            {
                if (DecisionPointsOf(declaration, separateLocalFunctions) is { } points)
                {
                    value = unrelatedBodies
                        ? Math.Max(value ?? 1, Math.Min(MaxCyclomatic, 1 + points))
                        : Math.Min(MaxCyclomatic, (value ?? 1) + points);
                }
            }

            if (value is { } cyclomatic)
            {
                record.Node.Attributes["cyclomatic"] = cyclomatic;
            }
        }
    }

    /**
     * Decision points inside the body of one declaration, or null when it has no
     * body. Iterative (Roslyn's descendant enumeration keeps its own stack), so a
     * deep tree does not grow the thread stack; stops at the cap.
     */
    private static int? DecisionPointsOf(SyntaxNode declaration, HashSet<SyntaxNode> separateLocalFunctions)
    {
        var points = 0;
        var visited = 0;
        var hasBody = false;
        foreach (var root in BodyRootsOf(declaration))
        {
            hasBody = true;
            foreach (var node in root.DescendantNodes(child => !separateLocalFunctions.Contains(child)))
            {
                visited += 1;
                points += DecisionPointsOfNode(node);
                if (visited > MaxComplexityNodes || points + 1 >= MaxCyclomatic)
                {
                    return MaxCyclomatic;
                }
            }
        }

        return hasBody ? points : null;
    }

    /** The syntax of the bodies of a declaration: block, expression body, accessor bodies. */
    private static IEnumerable<SyntaxNode> BodyRootsOf(SyntaxNode declaration)
    {
        switch (declaration)
        {
            case BaseMethodDeclarationSyntax method:
                return NonNull(method.Body, method.ExpressionBody);
            case LocalFunctionStatementSyntax localFunction:
                return NonNull(localFunction.Body, localFunction.ExpressionBody);
            case PropertyDeclarationSyntax property:
                return NonNull(property.ExpressionBody).Concat(AccessorBodies(property.AccessorList));
            case IndexerDeclarationSyntax indexer:
                return NonNull(indexer.ExpressionBody).Concat(AccessorBodies(indexer.AccessorList));
            default:
                return Array.Empty<SyntaxNode>();
        }
    }

    private static IEnumerable<SyntaxNode> AccessorBodies(AccessorListSyntax? accessors) =>
        accessors is null
            ? Array.Empty<SyntaxNode>()
            : accessors.Accessors.SelectMany(accessor => NonNull(accessor.Body, accessor.ExpressionBody));

    private static IEnumerable<SyntaxNode> NonNull(params SyntaxNode?[] nodes) =>
        nodes.Where(node => node is not null).Select(node => node!);

    /**
     * 1 for a decision point (spec section 2): if (also `else if`), `?:`, for /
     * foreach / while / do, catch and its `when` filter, every `when` of a switch
     * label or arm, `&&` and `||`, each case label and switch-expression arm
     * except the discard `_`. `default:`, `??`, `?.`, `??=`, finally and pattern
     * combinators add nothing.
     */
    private static int DecisionPointsOfNode(SyntaxNode node) => node.Kind() switch
    {
        SyntaxKind.IfStatement
            or SyntaxKind.ConditionalExpression
            or SyntaxKind.ForStatement
            or SyntaxKind.ForEachStatement
            or SyntaxKind.ForEachVariableStatement
            or SyntaxKind.WhileStatement
            or SyntaxKind.DoStatement
            or SyntaxKind.CatchClause
            or SyntaxKind.CatchFilterClause
            or SyntaxKind.WhenClause
            or SyntaxKind.LogicalAndExpression
            or SyntaxKind.LogicalOrExpression => 1,
        SyntaxKind.CaseSwitchLabel => IsDiscardName(((CaseSwitchLabelSyntax)node).Value) ? 0 : 1,
        SyntaxKind.CasePatternSwitchLabel => IsDiscardPattern(((CasePatternSwitchLabelSyntax)node).Pattern) ? 0 : 1,
        SyntaxKind.SwitchExpressionArm => IsDiscardPattern(((SwitchExpressionArmSyntax)node).Pattern) ? 0 : 1,
        _ => 0,
    };

    /**
     * The discard `_` of a case label or arm. A switch expression arm parses it as
     * a DiscardPattern; a switch statement label parses it as the identifier `_`
     * (alone, or as the constant pattern of a label that has a `when` clause).
     */
    private static bool IsDiscardPattern(PatternSyntax pattern) =>
        pattern is DiscardPatternSyntax || pattern is ConstantPatternSyntax { Expression: var expression } && IsDiscardName(expression);

    private static bool IsDiscardName(ExpressionSyntax expression) =>
        expression is IdentifierNameSyntax { Identifier.ValueText: "_" };
}
