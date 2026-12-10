using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* İstek doğrulama, yol normalizasyonu ve derleme oluşturma            */
    /* ------------------------------------------------------------------ */

    private static readonly CSharpParseOptions ParseOptions = new(languageVersion: LanguageVersion.Latest);

    /** Parse options of the project that owns `relativePath` (its preprocessor symbols); the default options for a loose file. */
    private static CSharpParseOptions ParseOptionsOf(
        string relativePath,
        IReadOnlyDictionary<string, ProjectSpec> projectByDirectory,
        Dictionary<string, CSharpParseOptions> cache)
    {
        var owner = ProjectModel.OwningProject(relativePath, projectByDirectory);
        if (owner is null)
        {
            return ParseOptions;
        }

        if (!cache.TryGetValue(owner, out var options))
        {
            var spec = projectByDirectory.Values.First(p => p.Path == owner);
            options = spec.PreprocessorSymbols.Count == 0 ? ParseOptions : ParseOptions.WithPreprocessorSymbols(spec.PreprocessorSymbols);
            cache[owner] = options;
        }

        return options;
    }

    private sealed record CompilationSet(
        string? ProjectPath,
        CSharpCompilation Compilation,
        IReadOnlyList<SourceEntry> Entries,
        SyntaxTree? GlobalUsingsTree);

    private static void ValidateRequest(WorkerRequest request)
    {
        if (request.Id.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null)
        {
            throw new ProtocolException(ProtocolErrorCodes.InvalidArgument, "'id' field is required");
        }

        if (string.IsNullOrWhiteSpace(request.Type))
        {
            throw new ProtocolException(ProtocolErrorCodes.InvalidArgument, "'type' field is required");
        }

        if (request.ProtocolVersion is not null && request.ProtocolVersion != ProtocolConstants.ProtocolVersion)
        {
            throw new ProtocolException(
                ProtocolErrorCodes.InvalidArgument,
                $"Unsupported protocol version: '{request.ProtocolVersion}' (supported: '{ProtocolConstants.ProtocolVersion}')");
        }

        if (request.ExtensionData is { Count: > 0 })
        {
            throw new ProtocolException(
                ProtocolErrorCodes.InvalidArgument,
                $"Request contains unknown field(s): {string.Join(", ", request.ExtensionData.Keys)}");
        }

        if (request.Files is null || request.Files.Count == 0)
        {
            throw new ProtocolException(ProtocolErrorCodes.InvalidArgument, "'files' field is required (at least one source)");
        }

        // Kaynak sınırları (TŞ §9 resource budget; K-010: yalnızca boyut
        // limitleri) — aşım LIMIT_EXCEEDED, süreç ölmez.
        if (request.Files.Count > ProtocolConstants.MaxFileCount)
        {
            throw new ProtocolException(
                ProtocolErrorCodes.LimitExceeded,
                $"file count limit exceeded: {request.Files.Count} > {ProtocolConstants.MaxFileCount}");
        }

        // Güvenlik bulgusu 4: maxNodes aralık denetimi — null → sert tavan;
        // 1..MaxResponseNodes dışı açık INVALID_ARGUMENT reddi (sessiz
        // clamp yerine; ADR-010 açık red kültürü).
        if (request.MaxNodes is < 1 or > ProtocolConstants.MaxResponseNodes)
        {
            throw new ProtocolException(
                ProtocolErrorCodes.InvalidArgument,
                $"maxNodes must be in the range 1..{ProtocolConstants.MaxResponseNodes}; received: {request.MaxNodes?.ToString(CultureInfo.InvariantCulture) ?? "null"}");
        }

        foreach (var file in request.Files)
        {
            if (file.Path is null || file.Content is null)
            {
                throw new ProtocolException(
                    ProtocolErrorCodes.InvalidArgument,
                    "files[] entry requires the 'path' and 'content' fields");
            }

            if (file.ExtensionData is { Count: > 0 })
            {
                throw new ProtocolException(
                    ProtocolErrorCodes.InvalidArgument,
                    $"files[] entry contains unknown field(s): {string.Join(", ", file.ExtensionData.Keys)}");
            }

            var contentBytes = Encoding.UTF8.GetByteCount(file.Content);
            if (contentBytes > ProtocolConstants.MaxFileContentBytes)
            {
                throw new ProtocolException(
                    ProtocolErrorCodes.LimitExceeded,
                    $"file content size limit exceeded: {file.Path} ({contentBytes} bytes > {ProtocolConstants.MaxFileContentBytes})");
            }
        }
    }

    private static string NormalizeRelativePath(string raw)
    {
        var posix = raw.Replace('\\', '/');
        if (posix.StartsWith('/') || Regex.IsMatch(posix, "^[a-zA-Z]:"))
        {
            throw new ProtocolException(
                ProtocolErrorCodes.InvalidArgument,
                $"Absolute source paths are not accepted: {raw}");
        }

        foreach (var segment in posix.Split('/'))
        {
            if (segment.Length == 0 || segment == ".")
            {
                throw new ProtocolException(
                    ProtocolErrorCodes.InvalidArgument,
                    $"Source path contains an empty/invalid segment: {raw}");
            }

            if (segment == "..")
            {
                throw new ProtocolException(
                    ProtocolErrorCodes.InvalidArgument,
                    $"Source path escapes the workspace root: {raw}");
            }
        }

        return posix;
    }

    private static string Sha256Hex(string content)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(content));
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    /**
     * Builds the compilations of the request. Without a project model every file
     * shares one compilation (historical behavior). With one, each project gets its
     * own compilation: its sources, its generated global usings and its transitive
     * ProjectReference closure as compilation references (dependencies first). All
     * compilations share the same MetadataReference instances, so symbols of a
     * referenced project are the referenced compilation's own source symbols.
     */
    private static List<CompilationSet> BuildCompilations(
        IReadOnlyList<SourceEntry> entries,
        IReadOnlyList<ProjectSpec> projects,
        IReadOnlyList<MetadataReference> references,
        List<string> warnings)
    {
        var projectByDirectory = projects.ToDictionary(p => p.Directory, StringComparer.Ordinal);
        var entriesByProject = new Dictionary<string, List<SourceEntry>>(StringComparer.Ordinal);
        var looseEntries = new List<SourceEntry>();
        foreach (var entry in entries)
        {
            var owner = ProjectModel.OwningProject(entry.RelativePath, projectByDirectory);
            if (owner is null)
            {
                looseEntries.Add(entry);
                continue;
            }

            if (!entriesByProject.TryGetValue(owner, out var list))
            {
                list = new List<SourceEntry>();
                entriesByProject.Add(owner, list);
            }

            list.Add(entry);
        }

        var projectsWithSources = projects.Where(p => entriesByProject.ContainsKey(p.Path)).ToList();
        var requestedPaths = projects.Select(p => p.Path).ToHashSet(StringComparer.Ordinal);
        var order = ProjectModel.CompilationOrder(projectsWithSources, requestedPaths, warnings, out var closure);

        var sets = new List<CompilationSet>();
        var built = new Dictionary<string, CSharpCompilation>(StringComparer.Ordinal);
        foreach (var project in order)
        {
            var projectEntries = entriesByProject[project.Path];
            var trees = projectEntries.Select(e => e.Tree).ToList();
            SyntaxTree? globalUsingsTree = null;
            if (project.GlobalUsings.Count > 0)
            {
                globalUsingsTree = CSharpSyntaxTree.ParseText(
                    ProjectModel.GlobalUsingsSource(project.GlobalUsings),
                    ParseOptions,
                    path: ProjectModel.GlobalUsingsPath(project));
                trees.Add(globalUsingsTree);
            }

            var projectReferences = references
                .Concat(closure[project.Path].Select(path => (MetadataReference)built[path].ToMetadataReference()))
                .ToList();
            var compilation = CSharpCompilation.Create(
                project.AssemblyName,
                trees,
                projectReferences,
                CompilationOptionsFor(projectEntries));
            built.Add(project.Path, compilation);
            sets.Add(new CompilationSet(project.Path, compilation, projectEntries, globalUsingsTree));
        }

        if (looseEntries.Count > 0 || sets.Count == 0)
        {
            sets.Insert(0, new CompilationSet(
                null,
                CSharpCompilation.Create(
                    ProjectModel.LooseAssemblyName,
                    looseEntries.Select(e => e.Tree),
                    references,
                    CompilationOptionsFor(looseEntries)),
                looseEntries,
                null));
        }

        return sets;
    }

    /**
     * Top-level statement içeren girdi yürütülebilir derlenmelidir (CS8805);
     * aksi halde kütüphane çıktısı CS5001 uyarısı üretmez. Derived per
     * compilation from its own sources → deterministic.
     */
    private static CSharpCompilationOptions CompilationOptionsFor(IReadOnlyList<SourceEntry> compilationEntries)
    {
        var hasTopLevelStatements = compilationEntries.Any(e =>
            e.Tree.GetRoot() is CompilationUnitSyntax unit &&
            unit.Members.OfType<GlobalStatementSyntax>().Any());
        var outputKind = hasTopLevelStatements ? OutputKind.ConsoleApplication : OutputKind.DynamicallyLinkedLibrary;
        return new CSharpCompilationOptions(outputKind, nullableContextOptions: NullableContextOptions.Enable);
    }

    /**
     * Tanılar: Roslyn 5.0 GetDiagnostics (parse+declaration+semantic+body)
     * tek çağrı; Warning+Error korunur, dosyaya eşlenir (1 tabanlı satır)
     * ve kanonik sıraya dizilir (TŞ §8 invariant iv). Aşama izole:
     * derin AST'de Roslyn bind/tanı aşaması InsufficientExecutionStackException
     * fırlatabilir (guard'lı) — yakalanır, bütün girdiye ADAPTER_INTERNAL
     * tanısı + uyarı yazılır ve analiz partial olarak sürer.
     * Each compilation (one per project) is isolated the same way.
     */
    private static List<DiagnosticOut> CollectCompilationDiagnostics(
        IReadOnlyList<SourceEntry> entries,
        IReadOnlyList<CompilationSet> compilationSets,
        List<DiagnosticOut> parseDiagnostics,
        GraphAssembler assembler,
        List<string> warnings,
        out int droppedDiagnostics)
    {
        var entryByTree = entries.ToDictionary(e => e.Tree, e => e);
        var diagnostics = parseDiagnostics;
        foreach (var set in compilationSets)
        {
            try
            {
                foreach (var diagnostic in set.Compilation.GetDiagnostics())
                {
                    if (diagnostic.Severity is not (DiagnosticSeverity.Error or DiagnosticSeverity.Warning))
                    {
                        continue;
                    }

                    if (set.GlobalUsingsTree is not null && diagnostic.Location.SourceTree == set.GlobalUsingsTree)
                    {
                        // The synthetic global usings are not a workspace file: a
                        // problem there (e.g. a namespace whose reference pack is
                        // missing) is reported as an explicit warning, never dropped.
                        assembler.AddWarning(
                            $"generated global using of project '{set.ProjectPath}' reported {diagnostic.Id}: {diagnostic.GetMessage(CultureInfo.InvariantCulture)}");
                        continue;
                    }

                    if (diagnostic.Location.SourceTree is not SyntaxTree sourceTree ||
                        !entryByTree.TryGetValue(sourceTree, out var entry))
                    {
                        continue; // dosya-dışı derleme tanısı bu protokolde taşınmaz
                    }

                    var lineSpan = diagnostic.Location.GetLineSpan();
                    var line = lineSpan.IsValid ? lineSpan.StartLinePosition.Line + 1 : 0;
                    diagnostics.Add(new DiagnosticOut
                    {
                        RelativePath = entry.RelativePath,
                        Code = diagnostic.Id,
                        Message = diagnostic.GetMessage(),
                        Line = line,
                    });
                }
            }
            catch (Exception ex)
            {
                foreach (var entry in set.Entries)
                {
                    diagnostics.Add(new DiagnosticOut
                    {
                        RelativePath = entry.RelativePath,
                        Code = "ADAPTER_INTERNAL",
                        Message = $"compilation diagnostics phase could not complete ({ex.GetType().Name}); input nesting depth exceeds the code budget",
                        Line = 0,
                    });
                }

                var phaseWarning = "diagnostics phase could not complete: " + ex.Message;
                warnings.Add(phaseWarning);
                assembler.ChargeMandatory(SerializedLength(phaseWarning) + 1);
            }
        }

        diagnostics.Sort((a, b) =>
        {
            var byPath = string.CompareOrdinal(a.RelativePath, b.RelativePath);
            if (byPath != 0)
            {
                return byPath;
            }

            var byLine = a.Line.CompareTo(b.Line);
            if (byLine != 0)
            {
                return byLine;
            }

            var byCode = string.CompareOrdinal(a.Code, b.Code);
            return byCode != 0 ? byCode : string.CompareOrdinal(a.Message, b.Message);
        });

        // Compiler diagnostics take at most their share of the response size
        // budget; the rest of the canonical order is not emitted (counted below).
        var keptDiagnostics = 0;
        while (keptDiagnostics < diagnostics.Count &&
               assembler.TryChargeDiagnostic(SerializedLength(diagnostics[keptDiagnostics]) + 1))
        {
            keptDiagnostics += 1;
        }

        droppedDiagnostics = diagnostics.Count - keptDiagnostics;
        if (droppedDiagnostics > 0)
        {
            diagnostics.RemoveRange(keptDiagnostics, droppedDiagnostics);
        }

        return diagnostics;
    }
}
