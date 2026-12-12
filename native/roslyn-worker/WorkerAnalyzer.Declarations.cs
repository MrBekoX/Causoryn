using System.Globalization;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* Faz 1: bildirimler → CONTAINS + registry                            */
    /* ------------------------------------------------------------------ */

    private static void WalkCompilationUnit(
        SourceEntry entry,
        NodeOut fileNode,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry,
        List<DiagnosticOut> diagnostics)
    {
        if (entry.Tree.GetRoot() is not CompilationUnitSyntax unit)
        {
            return;
        }

        var depthGuard = new DeclarationDepthGuard(diagnostics);
        foreach (var member in unit.Members)
        {
            WalkMember(entry, member, string.Empty, fileNode, model, assembler, registry, depth: 0, depthGuard);
        }
    }

    /**
     * Declaration nesting check run right after parsing (security finding
     * F29). Roslyn builds and completes namespace and type declarations
     * recursively without a stack guard: the densest nesting a 2,000,000-byte
     * file allows (222,222 nested classes) overflowed even the worker's 256 MB
     * stack. Levels are counted as WalkMember counts them (the members of a
     * top-level declaration are at level 1), except that a dotted namespace
     * name counts one level per part, because `namespace A.B.C` declares three
     * nested namespace symbols. Iterative, so the check itself cannot overflow
     * the stack. Returns the first declaration found beyond MaxTraversalDepth,
     * or null.
     */
    private static SyntaxNode? FirstMemberBeyondDeclarationLimit(SyntaxNode root)
    {
        if (root is not CompilationUnitSyntax unit)
        {
            return null;
        }

        var pending = new Stack<(SyntaxList<MemberDeclarationSyntax> Members, int Depth)>();
        pending.Push((unit.Members, 0));
        while (pending.Count > 0)
        {
            var (members, depth) = pending.Pop();
            foreach (var member in members)
            {
                if (depth > MaxTraversalDepth)
                {
                    return member;
                }

                switch (member)
                {
                    case BaseNamespaceDeclarationSyntax ns:
                        // The innermost part of a dotted name is a level of its own.
                        var parts = NamespaceNameParts(ns.Name);
                        if (depth + parts - 1 > MaxTraversalDepth)
                        {
                            return ns;
                        }

                        pending.Push((ns.Members, depth + parts));
                        break;

                    case TypeDeclarationSyntax type:
                        pending.Push((type.Members, depth + 1));
                        break;
                }
            }
        }

        return null;
    }

    private static int NamespaceNameParts(NameSyntax name)
    {
        var parts = 1;
        for (var current = name; current is QualifiedNameSyntax qualified; current = qualified.Left)
        {
            parts++;
        }

        return parts;
    }

    /**
     * Declaration walk (security finding F29): limited to MaxTraversalDepth
     * levels like WalkMemberHierarchies and VisitNode, with one diagnostic per
     * file. FirstMemberBeyondDeclarationLimit already removes every file that
     * nests deeper, so this limit is a second layer that keeps the walk bounded
     * on its own. A namespace's prefix is composed once (capped, CapText) and
     * shared by all of its children, so a deep nesting keeps one bounded prefix
     * per level instead of a growing copy per child.
     */
    private static void WalkMember(
        SourceEntry entry,
        SyntaxNode member,
        string nsPrefix,
        NodeOut fileNode,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry,
        int depth,
        DeclarationDepthGuard depthGuard)
    {
        if (assembler.ResponseBudgetExceeded)
        {
            return; // nothing more could be emitted (F9)
        }

        if (depth > MaxTraversalDepth)
        {
            depthGuard.Report(entry, member, assembler);
            return;
        }

        switch (member)
        {
            case NamespaceDeclarationSyntax ns:
                var nsChildPrefix = JoinNamespace(nsPrefix, ns.Name.ToString());
                foreach (var child in ns.Members)
                {
                    WalkMember(entry, child, nsChildPrefix, fileNode, model, assembler, registry, depth + 1, depthGuard);
                }

                break;

            case FileScopedNamespaceDeclarationSyntax fsns:
                var fsnsChildPrefix = JoinNamespace(nsPrefix, fsns.Name.ToString());
                foreach (var child in fsns.Members)
                {
                    WalkMember(entry, child, fsnsChildPrefix, fileNode, model, assembler, registry, depth + 1, depthGuard);
                }

                break;

            case TypeDeclarationSyntax extensionBlock when extensionBlock.IsKind(SyntaxKind.ExtensionBlockDeclaration):
                // A C# 14 `extension(...)` block has no name and is not a type: its members belong to the enclosing
                // static class, so they are registered under that class instead of under an empty-named container.
                RegisterTypeMembers(entry, extensionBlock, nsPrefix, assembler.EnsureNode("Class", nsPrefix, entry.RelativePath, null),
                    model, assembler, registry);
                break;

            case TypeDeclarationSyntax typeDecl:
                // A nested type's qualified name carries its containing types
                // (ECMA-334 §15.3.9: `Ns.Outer.Inner`), so two nested types of one
                // simple name never share a node and an edge never points at a
                // top-level type of the same name. The members of a type are
                // walked with the type's own qualified name as their prefix.
                var typeQualifiedName = RegisterType(entry, typeDecl, nsPrefix, fileNode, model, assembler, registry);
                foreach (var child in typeDecl.Members)
                {
                    WalkMember(entry, child, typeQualifiedName, fileNode, model, assembler, registry, depth + 1, depthGuard);
                }

                break;

            case GlobalStatementSyntax { Statement: LocalFunctionStatementSyntax localFunction }:
                RegisterTopLevelLocalFunction(entry, localFunction, fileNode, model, assembler, registry);
                break;

            case EnumDeclarationSyntax enumDecl:
                RegisterEnum(entry, enumDecl, nsPrefix, fileNode, model, assembler, registry);
                break;
        }
    }

    private static string JoinNamespace(string prefix, string name)
    {
        var trimmed = name.Trim();
        return CapText(prefix.Length == 0 ? trimmed : $"{prefix}.{trimmed}");
    }

    private static string RegisterType(
        SourceEntry entry,
        TypeDeclarationSyntax typeDecl,
        string nsPrefix,
        NodeOut fileNode,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry)
    {
        var name = typeDecl.Identifier.ValueText;
        var kind = TypeKindOf(typeDecl);
        var qualifiedName = JoinNamespace(nsPrefix, name);
        var record = assembler.EnsureNode(kind, qualifiedName, entry.RelativePath, null);
        var symbol = model.GetDeclaredSymbol(typeDecl);
        if (symbol is not null)
        {
            registry[symbol] = record;
            if (symbol.TypeKind == TypeKind.Class)
            {
                registry.Classes.Add((entry, symbol));
            }

            if (symbol.TypeKind is TypeKind.Class or TypeKind.Struct && !symbol.IsAbstract)
            {
                registry.ConcreteTypes.Add(symbol);
            }
        }

        AddContains(assembler, entry, typeDecl, fileNode, record,
            $"CONTAINS: the {kind.ToLowerInvariant()} declaration {qualifiedName} in {entry.RelativePath} was matched by AST span evidence.");

        RegisterTypeMembers(entry, typeDecl, qualifiedName, record, model, assembler, registry);
        return qualifiedName;
    }

    private static void RegisterTypeMembers(
        SourceEntry entry,
        TypeDeclarationSyntax typeDecl,
        string ownerQualifiedName,
        NodeRecord ownerRecord,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry)
    {
        foreach (var member in typeDecl.Members)
        {
            switch (member)
            {
                case MethodDeclarationSyntax method:
                    RegisterMethod(entry, method, ownerQualifiedName, ownerRecord, model, assembler, registry);
                    break;

                case ConstructorDeclarationSyntax ctor:
                    RegisterMember(entry, ctor, ownerQualifiedName, ownerRecord, "Method", "constructor",
                        model, assembler, registry);
                    break;

                case PropertyDeclarationSyntax property:
                    // Belgelenmiş yaklaşım: property, CIL düzeyinde erişimci
                    // metotlarına çözüldüğü için Method düğümüyle temsil edilir.
                    RegisterMember(entry, property, ownerQualifiedName, ownerRecord, "Method",
                        property.Identifier.ValueText, model, assembler, registry);
                    break;
            }
        }
    }

    private static void RegisterMember(
        SourceEntry entry,
        SyntaxNode declaration,
        string ownerQualifiedName,
        NodeRecord ownerRecord,
        string kind,
        string memberName,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry)
    {
        memberName = CapText(memberName);
        var qualifiedName = MemberQualifiedName(ownerQualifiedName, memberName);
        var record = assembler.EnsureNode(kind, qualifiedName, entry.RelativePath, null);
        record.Declarations.Add(declaration);
        var symbol = declaration switch
        {
            MethodDeclarationSyntax m => (ISymbol?)model.GetDeclaredSymbol(m),
            ConstructorDeclarationSyntax c => (ISymbol?)model.GetDeclaredSymbol(c),
            PropertyDeclarationSyntax p => (ISymbol?)model.GetDeclaredSymbol(p),
            _ => null,
        };
        if (symbol is not null)
        {
            registry[symbol] = record;
        }

        AddContains(assembler, entry, declaration, ownerRecord.Node, record,
            $"CONTAINS: member {memberName} inside the {ownerQualifiedName} declaration was matched by AST span evidence.");
    }

    private static void RegisterTopLevelLocalFunction(
        SourceEntry entry,
        LocalFunctionStatementSyntax localFunction,
        NodeOut fileNode,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry)
    {
        var symbol = model.GetDeclaredSymbol(localFunction);
        // Top-level local function sentetik Program sınıfına derlenir; bu
        // kural PROTOCOL.md'de belgelenmiştir (qualifiedName: Program.<ad>).
        var ownerDisplay = CapText(symbol?.ContainingType?.ToDisplayString() ?? "Program");
        var qualifiedName = MemberQualifiedName(ownerDisplay, localFunction.Identifier.ValueText);
        var record = assembler.EnsureNode("Function", qualifiedName, entry.RelativePath, null);
        record.Declarations.Add(localFunction);
        if (symbol is not null)
        {
            registry[symbol] = record;
        }

        AddContains(assembler, entry, localFunction, fileNode, record,
            $"CONTAINS: the local function declaration {qualifiedName} in {entry.RelativePath} was matched by AST span evidence.");
    }

    private static string TypeKindOf(TypeDeclarationSyntax typeDecl) => typeDecl switch
    {
        ClassDeclarationSyntax => "Class",
        InterfaceDeclarationSyntax => "Interface",
        StructDeclarationSyntax => "Type",
        RecordDeclarationSyntax recordDecl =>
            recordDecl.ClassOrStructKeyword.IsKind(SyntaxKind.StructKeyword) ? "Type" : "Class",
        _ => "Type",
    };

    private static void RegisterEnum(
        SourceEntry entry,
        EnumDeclarationSyntax enumDecl,
        string nsPrefix,
        NodeOut fileNode,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry)
    {
        var name = enumDecl.Identifier.ValueText;
        var qualifiedName = JoinNamespace(nsPrefix, name);
        var record = assembler.EnsureNode("Type", qualifiedName, entry.RelativePath, null);
        var symbol = model.GetDeclaredSymbol(enumDecl);
        if (symbol is not null)
        {
            registry[symbol] = record;
        }

        AddContains(assembler, entry, enumDecl, fileNode, record,
            $"CONTAINS: the enum declaration {qualifiedName} in {entry.RelativePath} was matched by AST span evidence.");
    }

    private static void AddContains(
        GraphAssembler assembler,
        SourceEntry entry,
        SyntaxNode declaration,
        NodeOut fromNode,
        NodeRecord toRecord,
        string rationale)
    {
        var from = assembler.EnsureNode(fromNode.Kind, fromNode.QualifiedName, fromNode.RelativePath, null);
        assembler.AddEdge("CONTAINS", from, WithDeclarationSpan(toRecord, entry, declaration), "verified",
            SpanEvidence(entry, declaration, "ast-span", rationale), null);
    }

    /** Reports the declaration depth limit once per file (WalkMember). */
    private sealed class DeclarationDepthGuard
    {
        private readonly List<DiagnosticOut> _diagnostics;
        private bool _reported;

        public DeclarationDepthGuard(List<DiagnosticOut> diagnostics)
        {
            _diagnostics = diagnostics;
        }

        public void Report(SourceEntry entry, SyntaxNode node, GraphAssembler assembler)
        {
            if (_reported)
            {
                return;
            }

            _reported = true;
            var lineSpan = entry.Tree.GetLineSpan(node.Span);
            AddMandatoryDiagnostic(_diagnostics, assembler, new DiagnosticOut
            {
                RelativePath = entry.RelativePath,
                Code = "ADAPTER_INTERNAL",
                Message = $"declaration nesting depth exceeded the {MaxTraversalDepth.ToString(CultureInfo.InvariantCulture)} limit; deeper declarations were skipped",
                Line = lineSpan.IsValid ? lineSpan.StartLinePosition.Line + 1 : 0,
            });
            assembler.AddWarning($"declaration depth limit exceeded: {entry.RelativePath} (deeper declarations skipped)");
        }
    }
}
