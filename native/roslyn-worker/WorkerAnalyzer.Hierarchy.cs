using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* Faz 1.5: Class Hierarchy Analysis (CHA — INHERITS / IMPLEMENTS)     */
    /* ------------------------------------------------------------------ */

    private static void ExtractTypeHierarchies(
        SourceEntry entry,
        IReadOnlyList<SourceEntry> entries,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry)
    {
        if (entry.Tree.GetRoot() is not CompilationUnitSyntax unit)
        {
            return;
        }

        foreach (var member in unit.Members)
        {
            WalkMemberHierarchies(entry, entries, member, model, assembler, registry, depth: 0);
        }
    }

    private static void WalkMemberHierarchies(
        SourceEntry entry,
        IReadOnlyList<SourceEntry> entries,
        SyntaxNode member,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry,
        int depth)
    {
        if (depth > MaxTraversalDepth)
        {
            return;
        }

        switch (member)
        {
            case NamespaceDeclarationSyntax ns:
                foreach (var child in ns.Members)
                {
                    WalkMemberHierarchies(entry, entries, child, model, assembler, registry, depth + 1);
                }

                break;

            case FileScopedNamespaceDeclarationSyntax fsns:
                foreach (var child in fsns.Members)
                {
                    WalkMemberHierarchies(entry, entries, child, model, assembler, registry, depth + 1);
                }

                break;

            case TypeDeclarationSyntax typeDecl:
                EmitTypeHierarchyEdges(entry, entries, typeDecl, model, assembler, registry);
                foreach (var child in typeDecl.Members)
                {
                    if (child is TypeDeclarationSyntax)
                    {
                        WalkMemberHierarchies(entry, entries, child, model, assembler, registry, depth + 1);
                    }
                }

                break;
        }
    }

    private static void EmitTypeHierarchyEdges(
        SourceEntry entry,
        IReadOnlyList<SourceEntry> entries,
        TypeDeclarationSyntax typeDecl,
        SemanticModel model,
        GraphAssembler assembler,
        SymbolRegistry registry)
    {
        if (typeDecl.BaseList is null || typeDecl.BaseList.Types.Count == 0)
        {
            return;
        }

        var declaredSymbol = model.GetDeclaredSymbol(typeDecl) as INamedTypeSymbol;
        var ownerRecord = declaredSymbol is null ? null : RegistryLookupPlain(registry, declaredSymbol);
        if (ownerRecord is null)
        {
            return;
        }

        var isInterfaceDecl = typeDecl is InterfaceDeclarationSyntax || declaredSymbol?.TypeKind == TypeKind.Interface;
        var isStructDecl = typeDecl is StructDeclarationSyntax ||
            (typeDecl is RecordDeclarationSyntax rec && rec.ClassOrStructKeyword.IsKind(SyntaxKind.StructKeyword));

        var declarationInRegion = IsDeclarationConfigurationDependent(entry, typeDecl);
        for (var i = 0; i < typeDecl.BaseList.Types.Count; i += 1)
        {
            var baseTypeSyntax = typeDecl.BaseList.Types[i];
            var typeInfo = model.GetTypeInfo(baseTypeSyntax.Type);
            var baseSymbol = (typeInfo.Type ?? typeInfo.ConvertedType) as INamedTypeSymbol;
            var isResolved = baseSymbol is not null && baseSymbol.TypeKind != TypeKind.Error;
            var inRegion = isResolved && (declarationInRegion || IsConfigurationDependent(entry, baseTypeSyntax));
            var viaAlias = isResolved && !inRegion && IsAliasConfigurationDependent(model, entries, baseTypeSyntax.Type);
            var pathUncertain = isResolved && !inRegion && !viaAlias && entry.PathUncertain;
            var edgeResolution = inRegion || viaAlias || pathUncertain ? "heuristic" : "verified";

            if (isResolved)
            {
                // Skip trivial runtime base types so graphs aren't polluted by every class/struct/enum.
                if (baseSymbol!.SpecialType is SpecialType.System_Object or SpecialType.System_ValueType or SpecialType.System_Enum)
                {
                    continue;
                }

                var edgeKind = isInterfaceDecl
                    ? "INHERITS"
                    : baseSymbol.TypeKind == TypeKind.Interface
                        ? "IMPLEMENTS"
                        : "INHERITS";

                var originalTarget = baseSymbol.OriginalDefinition;
                var targetRecord = RegistryLookupPlain(registry, baseSymbol);
                if (targetRecord is null && originalTarget.DeclaringSyntaxReferences.Length > 0)
                {
                    var declRelPath = RelativePathOfDeclaration(entries, originalTarget);
                    if (declRelPath is not null)
                    {
                        targetRecord = assembler.EnsureNode(
                            CatalogKindOf(originalTarget),
                            TypeQualifiedName(originalTarget),
                            declRelPath,
                            null);
                        registry[originalTarget] = targetRecord;
                    }
                }

                if (targetRecord is not null)
                {
                    if (targetRecord.Key == ownerRecord.Key)
                    {
                        continue;
                    }

                    assembler.AddEdge(edgeKind, ownerRecord, targetRecord, edgeResolution,
                        SpanEvidence(entry, baseTypeSyntax, "semantic-symbol",
                            $"{edgeKind}: the {ownerRecord.Node.QualifiedName} declaration was resolved to type {targetRecord.Node.QualifiedName} by the Roslyn semantic model ({(inRegion ? "heuristic: the declaration stands in a conditional-compilation region (#if/#elif/#else)" : viaAlias ? "heuristic: the name is a using alias declared in a conditional-compilation region" : pathUncertain ? "heuristic: the file may not be compiled by the project" : "verified")})."),
                        inRegion ? ConfigurationAmbiguity(targetRecord.Node.QualifiedName) : viaAlias ? AliasAmbiguity(targetRecord.Node.QualifiedName) : pathUncertain ? ReasonAmbiguity(PathUncertainReason, targetRecord.Node.QualifiedName) : null);
                    continue;
                }

                var externalName = TypeQualifiedName(originalTarget);
                if (string.IsNullOrEmpty(externalName))
                {
                    continue;
                }

                var externalRecord = assembler.EnsureExternal(externalName);
                assembler.AddEdge(edgeKind, ownerRecord, externalRecord, edgeResolution,
                    SpanEvidence(entry, baseTypeSyntax, "semantic-symbol",
                        $"{edgeKind}: the {ownerRecord.Node.QualifiedName} declaration was resolved to type {externalName} outside the analysis set; the external source is represented as an explicit UnknownExternal node{(inRegion ? "; the declaration stands in a conditional-compilation region (#if/#elif/#else) (heuristic)" : viaAlias ? "; the name is a using alias declared in a conditional-compilation region (heuristic)" : pathUncertain ? "; the file may not be compiled by the project (heuristic)" : string.Empty)}."),
                    inRegion ? ConfigurationAmbiguity(externalName) : viaAlias ? AliasAmbiguity(externalName) : pathUncertain ? ReasonAmbiguity(PathUncertainReason, externalName) : null);
                continue;
            }

            var rawName = CapText(baseTypeSyntax.Type.ToString().Trim());
            if (rawName.Length == 0)
            {
                continue;
            }

            var unresolvedKind = isInterfaceDecl
                ? "INHERITS"
                : isStructDecl || i > 0
                    ? "IMPLEMENTS"
                    : LooksLikeCSharpInterfaceName(rawName) && baseTypeSyntax is not PrimaryConstructorBaseTypeSyntax
                        ? "IMPLEMENTS"
                        : "INHERITS";

            var unresolvedTarget = assembler.EnsureExternal(rawName);
            assembler.AddEdge(unresolvedKind, ownerRecord, unresolvedTarget, "unresolved",
                SpanEvidence(entry, baseTypeSyntax, "ast-span",
                    $"{unresolvedKind}: inheritance target '{rawName}' in {ownerRecord.Node.QualifiedName} could not be resolved; marked unresolved on an explicit UnknownExternal node."),
                null);
            assembler.AddWarning(
                $"{unresolvedKind} unresolved: {entry.RelativePath} '{ownerRecord.Node.QualifiedName}' -> '{rawName}' (unresolved, UnknownExternal node emitted)");
        }
    }

    private static bool LooksLikeCSharpInterfaceName(string typeText)
    {
        var genericIdx = typeText.IndexOf('<');
        var withoutGeneric = genericIdx >= 0 ? typeText.Substring(0, genericIdx) : typeText;
        var dotIdx = withoutGeneric.LastIndexOf('.');
        var simpleName = dotIdx >= 0 ? withoutGeneric.Substring(dotIdx + 1) : withoutGeneric;
        return simpleName.Length >= 2 && simpleName[0] == 'I' && char.IsUpper(simpleName[1]);
    }

    private static string? RelativePathOfDeclaration(IReadOnlyList<SourceEntry> entries, ISymbol symbol)
    {
        foreach (var reference in symbol.DeclaringSyntaxReferences)
        {
            foreach (var entry in entries)
            {
                if (entry.Tree.Equals(reference.SyntaxTree))
                {
                    return entry.RelativePath;
                }
            }
        }

        return null;
    }
}
