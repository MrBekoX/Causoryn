using System.Globalization;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* Faz 4: IMPORTS (dosya → dosya, semantic model ile çözülmüş tip      */
    /* başvuruları)                                                        */
    /* ------------------------------------------------------------------ */

    /**
     * Bounds of the IMPORTS phase (bounded work on untrusted input). Resolving a
     * name asks the semantic model to bind it, and binding a name inside a very
     * deep expression or type-argument chain re-binds the whole enclosing
     * statement, so resolving every name of a chain n levels deep is quadratic
     * (8,000 chained calls ran for minutes).
     *
     * The file is therefore split into REGIONS: every child of a container
     * (compilation unit, namespace, type) that is not itself a container, member
     * or global statement (a using directive, an attribute list, a base list, a
     * constraint clause, a primary-constructor parameter list, ...), and every
     * child of a member (its signature parts, its bodies; a method body's
     * statements are regions of their own). A region taller than
     * MaxImportRegionHeight (the same limit the calls phase uses) is skipped as a
     * whole, the rest of the member (e.g. its signature) is still resolved; the
     * cost of a resolved name is charged as its region's height, so the work per
     * file is at most MaxImportWorkPerFile units, and at most
     * MaxImportScanNamesPerFile names are resolved. Real code stays far below all
     * three (a call chain of 100 links is ~210 levels high). A file that reaches
     * one keeps the edges found so far and gets a mandatory ADAPTER_INTERNAL
     * diagnostic (status `partial`), once per file and limit.
     */
    private const int MaxImportRegionHeight = MaxTraversalDepth;

    private const int MaxImportScanNamesPerFile = 100_000;

    private const long MaxImportWorkPerFile = 3_000_000;

    /**
     * A source file IMPORTS another source file of the analysis set when it
     * references a type the other file declares: any name in the file that the
     * Roslyn semantic model resolves to a type, or to a member of a type (the
     * member's containing type), whose declaration lies in that other file. A
     * `using` directive alone creates no edge — only a resolved reference does
     * (a namespace has no declaring file). Types outside the analysis set (BCL,
     * packages) create no edge. One edge per (file, file) pair, resolution
     * `verified`, evidence = the first resolved reference in document order.
     */
    private static void ExtractImports(
        SourceEntry entry,
        IReadOnlyDictionary<SyntaxTree, SourceEntry> entryByTree,
        SemanticModel model,
        GraphAssembler assembler,
        List<DiagnosticOut> diagnostics)
    {
        var fileRecord = assembler.EnsureNode("File", entry.RelativePath, entry.RelativePath, null);
        var targetsByType = new Dictionary<INamedTypeSymbol, List<string>>(SymbolEqualityComparer.Default);
        var firstReference = new SortedDictionary<string, (SyntaxNode Node, string TypeName)>(StringComparer.Ordinal);
        var scanned = 0;
        long work = 0;
        var depthReported = false;
        var limitReported = false;

        // Explicit stack, children pushed in reverse: document order without
        // recursion, so a deep expression cannot overflow this phase.
        var pending = new Stack<(SyntaxNode Node, bool IsParent)>();
        pending.Push((entry.Tree.GetRoot(), true));
        while (pending.Count > 0)
        {
            var (node, isParent) = pending.Pop();
            if (isParent)
            {
                foreach (var child in node.ChildNodes().Reverse())
                {
                    pending.Push((child, IsRegionParent(child)));
                }

                continue;
            }

            var height = RegionHeight(node, MaxImportRegionHeight);
            if (height > MaxImportRegionHeight)
            {
                if (!depthReported)
                {
                    depthReported = true;
                    ReportImportsLimit(entry, assembler, diagnostics, node,
                        $"IMPORTS region nested deeper than {MaxImportRegionHeight.ToString(CultureInfo.InvariantCulture)} syntax levels was not resolved; its references create no IMPORTS edges",
                        $"IMPORTS depth limit exceeded: {entry.RelativePath} (regions nested deeper than {MaxImportRegionHeight.ToString(CultureInfo.InvariantCulture)} syntax levels were not resolved)");
                }

                continue;
            }

            foreach (var name in node.DescendantNodesAndSelf().Where(n => n is IdentifierNameSyntax or GenericNameSyntax))
            {
                scanned += 1;
                work += height + 1;
                if (scanned > MaxImportScanNamesPerFile || work > MaxImportWorkPerFile)
                {
                    limitReported = true;
                    ReportImportsLimit(entry, assembler, diagnostics, name,
                        $"IMPORTS scan limit reached (at most {MaxImportScanNamesPerFile.ToString(CultureInfo.InvariantCulture)} names or {MaxImportWorkPerFile.ToString(CultureInfo.InvariantCulture)} work units per file); later names were not resolved",
                        $"IMPORTS scan limit reached: {entry.RelativePath} (later names were not resolved)");
                    break;
                }

                var type = ReferencedType(model.GetSymbolInfo(name).Symbol);
                if (type is null)
                {
                    continue;
                }

                if (!targetsByType.TryGetValue(type, out var targets))
                {
                    targets = DeclaringFiles(type, entryByTree).Where(path => path != entry.RelativePath).ToList();
                    targetsByType[type] = targets;
                }

                foreach (var target in targets)
                {
                    if (!firstReference.ContainsKey(target))
                    {
                        firstReference[target] = (name, TypeQualifiedName(type));
                    }
                }
            }

            if (limitReported)
            {
                break;
            }
        }

        foreach (var (targetPath, reference) in firstReference)
        {
            var targetRecord = assembler.EnsureNode("File", targetPath, targetPath, null);
            assembler.AddEdge("IMPORTS", fileRecord, targetRecord, "verified",
                SpanEvidence(entry, reference.Node, "semantic-symbol",
                    $"IMPORTS: {entry.RelativePath} references type {reference.TypeName} declared in {targetPath}; the reference was resolved by the Roslyn semantic model (verified)."),
                null);
        }
    }

    /** Mandatory diagnostic (status `partial`) plus warning for a bound the IMPORTS phase hit; callers report once per file and limit. */
    private static void ReportImportsLimit(
        SourceEntry entry,
        GraphAssembler assembler,
        List<DiagnosticOut> diagnostics,
        SyntaxNode node,
        string diagnosticMessage,
        string warning)
    {
        var lineSpan = entry.Tree.GetLineSpan(node.Span);
        AddMandatoryDiagnostic(diagnostics, assembler, new DiagnosticOut
        {
            RelativePath = entry.RelativePath,
            Code = "ADAPTER_INTERNAL",
            Message = diagnosticMessage,
            Line = lineSpan.IsValid ? lineSpan.StartLinePosition.Line + 1 : 0,
        });
        AddMandatoryWarning(assembler, warning);
    }

    /**
     * A node whose children are regions of their own or further region parents:
     * containers (namespaces, types, enums), members that hold code or type
     * references, global statements, accessors, and the block body of a member or
     * accessor (its statements are regions).
     */
    private static bool IsRegionParent(SyntaxNode node) =>
        node is MemberDeclarationSyntax or GlobalStatementSyntax or AccessorListSyntax or AccessorDeclarationSyntax
        || node is BlockSyntax { Parent: MemberDeclarationSyntax or AccessorDeclarationSyntax };

    /** Height of `root`'s subtree (root = 0); iterative, stops at the first level beyond `limit` and returns limit + 1. */
    private static int RegionHeight(SyntaxNode root, int limit)
    {
        var tallest = 0;
        var pending = new Stack<(SyntaxNode Node, int Depth)>();
        pending.Push((root, 0));
        while (pending.Count > 0)
        {
            var (node, depth) = pending.Pop();
            if (depth > limit)
            {
                return limit + 1;
            }

            tallest = Math.Max(tallest, depth);
            foreach (var child in node.ChildNodes())
            {
                pending.Push((child, depth + 1));
            }
        }

        return tallest;
    }

    /**
     * The type a resolved symbol stands for: the type itself, a type behind an
     * alias, the element of an array or pointer, or the containing type of a
     * member. Namespaces, locals, parameters and type parameters stand for no type.
     */
    private static INamedTypeSymbol? ReferencedType(ISymbol? symbol)
    {
        switch (symbol)
        {
            case null:
                return null;
            case IAliasSymbol alias:
                return ReferencedType(alias.Target);
            case INamedTypeSymbol named:
                return named.OriginalDefinition;
            case IArrayTypeSymbol array:
                return ReferencedType(array.ElementType);
            case IPointerTypeSymbol pointer:
                return ReferencedType(pointer.PointedAtType);
            case ITypeSymbol:
            case INamespaceSymbol:
            case ILocalSymbol:
            case IParameterSymbol:
            case ILabelSymbol:
            case IRangeVariableSymbol:
            case IDiscardSymbol:
                return null;
            case IMethodSymbol method:
                return (method.ReducedFrom ?? method).ContainingType?.OriginalDefinition;
            default:
                return symbol.ContainingType?.OriginalDefinition;
        }
    }

    /** Distinct workspace paths of the files that declare `type` (partial types: several), sorted. */
    private static IEnumerable<string> DeclaringFiles(
        INamedTypeSymbol type,
        IReadOnlyDictionary<SyntaxTree, SourceEntry> entryByTree)
    {
        var paths = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var reference in type.DeclaringSyntaxReferences)
        {
            if (entryByTree.TryGetValue(reference.SyntaxTree, out var declaring))
            {
                paths.Add(declaring.RelativePath);
            }
        }

        return paths;
    }
}
