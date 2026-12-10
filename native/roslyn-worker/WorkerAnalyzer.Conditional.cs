using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* Conditional compilation (`#if` / `#elif` / `#else`)                */
    /* ------------------------------------------------------------------ */

    /**
     * Why a fact that stands inside a conditional-compilation region is not
     * `verified`: the compiler builds the file once per build configuration
     * (ECMA-334 §6.5.4 conditional compilation directives; the target framework
     * symbols `NET10_0_OR_GREATER`, `DEBUG` and the project's `DefineConstants`
     * decide which branch is compiled), the worker parses it for one configuration
     * only, so the fact holds in the configurations that select its branch.
     */
    private const string ConditionalCompilationReason =
        "The fact stands in a conditional-compilation region (#if/#elif/#else): it holds only in the build configurations that select its branch. The worker parses the file once, with the project's default (Debug) configuration symbols.";

    /**
     * The branches of the `#if` groups of one file: the text between a conditional
     * directive and the next directive of its group (`#elif`, `#else`, `#endif`),
     * active or skipped. Computed once per file after parsing. A fact is
     * configuration-dependent when its syntax lies in a branch (a call, a statement),
     * or when a branch overlaps the header of the declaration that carries it
     * (attributes, modifiers, base list: what a route, a test or an inheritance edge
     * is read from), or when a group stands wholly in the leading trivia of that
     * declaration (its branch text was skipped, so the declaration's attributes may
     * differ in another configuration).
     */
    private sealed class ConditionalRegions
    {
        public static readonly ConditionalRegions None = new(Array.Empty<TextSpan>());

        private readonly TextSpan[] _branches;

        private ConditionalRegions(TextSpan[] branches)
        {
            _branches = branches;
        }

        public bool IsEmpty => _branches.Length == 0;

        public static ConditionalRegions From(SyntaxTree tree)
        {
            var root = tree.GetRoot();
            if (!root.ContainsDirectives)
            {
                return None;
            }

            var branches = new List<TextSpan>();
            foreach (var trivia in root.DescendantTrivia(descendIntoTrivia: false).Where(t => t.IsDirective))
            {
                if (trivia.GetStructure() is not IfDirectiveTriviaSyntax start)
                {
                    continue;
                }

                var chain = start.GetRelatedDirectives();
                for (var i = 0; i + 1 < chain.Count; i += 1)
                {
                    var from = chain[i].FullSpan.End;
                    var to = chain[i + 1].SpanStart;
                    if (to > from)
                    {
                        branches.Add(TextSpan.FromBounds(from, to));
                    }
                }
            }

            return branches.Count == 0 ? None : new ConditionalRegions(branches.ToArray());
        }

        /** A branch overlaps `span` (a call site's callee, a header, a statement). */
        public bool Overlaps(TextSpan span)
        {
            foreach (var branch in _branches)
            {
                if (branch.Start < span.End && span.Start < branch.End)
                {
                    return true;
                }
                else if (span.Length == 0 && branch.Contains(span.Start))
                {
                    return true;
                }
            }

            return false;
        }

        /** A branch lies wholly inside `span`. */
        public bool ContainsBranchWithin(TextSpan span)
        {
            foreach (var branch in _branches)
            {
                if (branch.Start >= span.Start && branch.End <= span.End)
                {
                    return true;
                }
            }

            return false;
        }
    }

    /** The call site's own syntax (callee expression or created type) stands in a branch. */
    private static bool IsConfigurationDependent(SourceEntry entry, SyntaxNode callSite)
    {
        if (entry.Regions.IsEmpty)
        {
            return false;
        }

        var head = callSite switch
        {
            InvocationExpressionSyntax invocation => TextSpan.FromBounds(invocation.SpanStart, invocation.Expression.Span.End),
            ObjectCreationExpressionSyntax creation => TextSpan.FromBounds(creation.SpanStart, creation.Type.Span.End),
            _ => callSite.Span,
        };
        return entry.Regions.Overlaps(head);
    }

    /**
     * The header of a declaration (attributes, modifiers, name, parameters, base list,
     * constraints) is affected by a conditional-compilation group: a branch overlaps
     * it, or a branch stands wholly in the declaration's leading trivia.
     */
    private static bool IsHeaderConfigurationDependent(SourceEntry entry, SyntaxNode declaration)
    {
        if (entry.Regions.IsEmpty)
        {
            return false;
        }

        var headerEnd = declaration switch
        {
            BaseMethodDeclarationSyntax method => (method.Body ?? (SyntaxNode?)method.ExpressionBody)?.SpanStart ?? declaration.Span.End,
            TypeDeclarationSyntax type => type.OpenBraceToken.IsMissing ? declaration.Span.End : type.OpenBraceToken.SpanStart,
            PropertyDeclarationSyntax property => property.AccessorList?.SpanStart ?? property.ExpressionBody?.SpanStart ?? declaration.Span.End,
            _ => declaration.Span.End,
        };
        if (headerEnd < declaration.SpanStart)
        {
            headerEnd = declaration.Span.End;
        }

        var header = TextSpan.FromBounds(declaration.SpanStart, headerEnd);
        var leading = TextSpan.FromBounds(declaration.FullSpan.Start, declaration.SpanStart);
        return entry.Regions.Overlaps(header) || entry.Regions.ContainsBranchWithin(leading);
    }

    /** The declaration, or any declaration that encloses it, depends on the build configuration. */
    private static bool IsDeclarationConfigurationDependent(SourceEntry entry, SyntaxNode declaration)
    {
        if (entry.Regions.IsEmpty)
        {
            return false;
        }

        for (var current = declaration; current is not null; current = current.Parent)
        {
            if (current is MemberDeclarationSyntax and not BaseNamespaceDeclarationSyntax && IsHeaderConfigurationDependent(entry, current))
            {
                return true;
            }
        }

        return false;
    }

    private const string AliasConfigurationReason =
        "The name is bound through a using alias whose directive stands in a conditional-compilation region (#if/#elif/#else): another build configuration binds the same name to another type.";

    /**
     * A receiver or type name of `head` (arguments are not part of it) is a using alias that a
     * conditional-compilation branch declares: the build configuration chooses what it denotes.
     */
    private static bool IsAliasConfigurationDependent(SemanticModel model, IReadOnlyList<SourceEntry> entries, SyntaxNode? head)
    {
        if (head is null)
        {
            return false;
        }

        var aliasNames = RegionAliasNames(entries);
        if (aliasNames.Count == 0)
        {
            return false;
        }

        foreach (var name in head.DescendantNodesAndSelf(node => node == head || node is not (ArgumentListSyntax or AnonymousFunctionExpressionSyntax or InvocationExpressionSyntax or ElementAccessExpressionSyntax)).OfType<IdentifierNameSyntax>())
        {
            if (!aliasNames.Contains(name.Identifier.ValueText) || model.GetAliasInfo(name) is not { } alias)
            {
                continue;
            }

            foreach (var reference in alias.DeclaringSyntaxReferences)
            {
                var declaring = entries.FirstOrDefault(e => e.Tree == reference.SyntaxTree);
                if (declaring is { Regions.IsEmpty: false } && declaring.Regions.Overlaps(reference.GetSyntax().Span))
                {
                    return true;
                }
            }
        }

        return false;
    }

    private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<IReadOnlyList<SourceEntry>, HashSet<string>> RegionAliasNamesByEntries = new();

    /** The names of the using aliases declared inside a conditional-compilation region (computed once per analysis set; asking the semantic model about every name of a long call chain is quadratic). */
    private static HashSet<string> RegionAliasNames(IReadOnlyList<SourceEntry> entries) =>
        RegionAliasNamesByEntries.GetValue(entries, list =>
        {
            var names = new HashSet<string>(StringComparer.Ordinal);
            foreach (var entry in list)
            {
                if (entry.Regions.IsEmpty)
                {
                    continue;
                }

                foreach (var directive in entry.Tree.GetRoot().DescendantNodes(node => node is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax).OfType<UsingDirectiveSyntax>())
                {
                    if (directive.Alias is { } alias && entry.Regions.Overlaps(directive.Span))
                    {
                        names.Add(alias.Name.Identifier.ValueText);
                    }
                }
            }

            return names;
        });

    private static AmbiguityOut AliasAmbiguity(params string[] candidates) => new()
    {
        Candidates = candidates.Take(MaxAmbiguityCandidates).Select(CapText).ToList(),
        Reason = AliasConfigurationReason,
    };

    private static AmbiguityOut ConfigurationAmbiguity(params string[] candidates) => new()
    {
        Candidates = candidates.Take(MaxAmbiguityCandidates).Select(CapText).ToList(),
        Reason = ConditionalCompilationReason,
    };
}
