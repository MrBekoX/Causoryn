using System.Globalization;
using System.Text.Json;
using Microsoft.CodeAnalysis;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /* ------------------------------------------------------------------ */
    /* Graf birleştirici (node/kenar bütçesi ve kanonik sıralama)          */
    /* ------------------------------------------------------------------ */

    private sealed class GraphAssembler
    {
        private readonly Dictionary<string, NodeRecord> _nodes = new(StringComparer.Ordinal);
        private readonly Dictionary<string, EdgeRecord> _edges = new(StringComparer.Ordinal);
        private readonly HashSet<string> _warningSeen = new(StringComparer.Ordinal);

        /**
         * Güvenlik bulgusu 4: yanıt node bütçesi. _nodes.Count limitte
         * kaldığında yeni node'lar ADMIT EDİLMEZ; admit edilmemiş uçlu
         * kenarlar da eklenmez (dangling edge yok — worker çıktısı
         * createSnapshot dangling refine'ından geçmek zorundadır).
         * Truncated=true → yanıt RESPONSE_TRUNCATED tanısı alır ve
         * status "partial" olur (sessiz kesim yoktur).
         */
        private readonly int _nodeLimit;

        /** Serialized response characters charged so far (see Charge / ChargeMandatory). */
        private long _responseChars;

        /** Of _responseChars, the part spent on compiler diagnostics (TryChargeDiagnostic). */
        private long _diagnosticChars;

        private bool _warningsSuppressed;

        public bool Truncated { get; private set; }

        /**
         * Response size budget (security finding F9): every record the response
         * carries is charged with the length it has in the serialized JSON line
         * (field names, kinds, spans, source hashes and escaping included, see
         * SerializedLength); once MaxResponseChars is reached nothing more is
         * admitted (sticky), the response gets a RESPONSE_TRUNCATED diagnostic
         * and status "partial", and the remaining analysis phases are skipped.
         */
        public bool ResponseBudgetExceeded { get; private set; }

        public GraphAssembler(int nodeLimit)
        {
            _nodeLimit = nodeLimit;
        }

        public List<string> Warnings { get; } = new();

        private bool Charge(long chars)
        {
            if (ResponseBudgetExceeded || _responseChars + chars > MaxResponseChars)
            {
                ResponseBudgetExceeded = true;
                return false;
            }

            _responseChars += chars;
            return true;
        }

        /**
         * Charges an entry that is always emitted (the envelope, request-level
         * warnings, phase diagnostics); it never refuses, but what it uses is no
         * longer available to the graph.
         */
        public void ChargeMandatory(long chars)
        {
            _responseChars += chars;
            if (_responseChars > MaxResponseChars)
            {
                ResponseBudgetExceeded = true;
            }
        }

        /**
         * Charges one compiler diagnostic: refused once diagnostics would use more
         * than MaxDiagnosticResponseChars, or the response more than its budget,
         * so a file full of errors leaves room for the graph. A refusal does not
         * close the budget for the graph.
         */
        public bool TryChargeDiagnostic(long chars)
        {
            if (_diagnosticChars + chars > MaxDiagnosticResponseChars || _responseChars + chars > MaxResponseChars)
            {
                return false;
            }

            _diagnosticChars += chars;
            _responseChars += chars;
            return true;
        }

        public NodeRecord EnsureNode(string kind, string qualifiedName, string? relativePath, Dictionary<string, object>? attributes)
        {
            if (!GraphKinds.NodeKinds.Contains(kind))
            {
                throw new ProtocolException(
                    ProtocolErrorCodes.InternalError,
                    $"node kind outside the catalog cannot be emitted: {kind}");
            }

            var key = NodeKey(kind, qualifiedName, relativePath);
            if (_nodes.TryGetValue(key, out var existing))
            {
                return existing;
            }

            var record = new NodeRecord(
                new NodeRefOut { Kind = kind, QualifiedName = qualifiedName, RelativePath = relativePath },
                new NodeOut
                {
                    Kind = kind,
                    QualifiedName = qualifiedName,
                    Language = ProtocolConstants.Language,
                    RelativePath = relativePath,
                    Attributes = attributes ?? new Dictionary<string, object>(),
                },
                key);
            if (_nodes.Count >= _nodeLimit)
            {
                // Limit dolu: kayıt EMİSİYONA GİRMEZ; referansı döner ki
                // çağıran akış bozulmasın, ama AddEdge bu kaydı admit
                // saymaz (dangling üretmez).
                Truncated = true;
                return record;
            }

            if (!Charge(NodeResponseChars(record.Node)))
            {
                return record; // not admitted, like the node limit above
            }

            _nodes.Add(key, record);
            return record;
        }

        public NodeRecord EnsureExternal(string qualifiedName)
        {
            return EnsureNode("UnknownExternal", qualifiedName, null, null);
        }

        public void AddEdge(string kind, NodeRecord from, NodeRecord to, string resolution, EvidenceOut evidence, AmbiguityOut? ambiguity)
        {
            if (!GraphKinds.EdgeKinds.Contains(kind))
            {
                throw new ProtocolException(
                    ProtocolErrorCodes.InternalError,
                    $"edge kind outside the catalog cannot be emitted: {kind}");
            }

            // Güvenlik bulgusu 4: ucu admit edilmemiş (limit aşımı) kenar
            // yayınlanmaz — truncated kenar, dangling üretmemek için bilinçli
            // düşüştür; Truncated zaten node reddinde işaretlenir.
            if (!_nodes.ContainsKey(from.Key) || !_nodes.ContainsKey(to.Key))
            {
                return;
            }

            var key = $"{kind}\u001e{from.Key}\u001e{to.Key}";
            if (!_edges.TryGetValue(key, out var record))
            {
                if (!Charge(EdgeResponseChars(kind, from, to, resolution, ambiguity) + EvidenceResponseChars(evidence)))
                {
                    return;
                }

                record = new EdgeRecord(from, to, kind, resolution, ambiguity);
                _edges.Add(key, record);
                record.AddEvidence(evidence);
                return;
            }

            // One edge per (kind, from, to) is as certain as its most certain evidence: a call that
            // stands in a conditional-compilation region (heuristic) next to a call outside every
            // region (verified) is a verified edge, whichever call the walk reaches first.
            if (ResolutionRank(resolution) > ResolutionRank(record.Resolution))
            {
                record.Upgrade(resolution, ambiguity);
            }

            if (!record.HasEvidence(evidence) && !Charge(EvidenceResponseChars(evidence)))
            {
                return; // the edge keeps the evidence it already has (>= 1)
            }

            record.AddEvidence(evidence);
        }

        public void AddWarning(string message)
        {
            if (_warningSeen.Contains(message))
            {
                return;
            }

            if (!Charge(SerializedLength(message) + 1))
            {
                if (!_warningsSuppressed)
                {
                    _warningsSuppressed = true;
                    Warnings.Add("further warnings were not emitted: the response size budget was reached");
                }

                return;
            }

            _warningSeen.Add(message);
            Warnings.Add(message);
        }

        /** The admitted nodes, in no particular order. */
        public IEnumerable<NodeRecord> Records => _nodes.Values;

        public List<NodeOut> SortedNodes() =>
            _nodes.Values.OrderBy(n => n.Key, StringComparer.Ordinal).Select(n => n.Node).ToList();

        public List<EdgeOut> SortedEdges() =>
            _edges.Values.OrderBy(EdgeSortKey, StringComparer.Ordinal).Select(e => e.ToOut()).ToList();

        public List<EvidenceOut> SortedDistinctEvidence()
        {
            var seen = new Dictionary<string, EvidenceOut>(StringComparer.Ordinal);
            foreach (var edge in _edges.Values)
            {
                foreach (var evidence in edge.Evidence)
                {
                    var key = EvidenceKey(evidence);
                    if (!seen.ContainsKey(key))
                    {
                        seen.Add(key, evidence);
                    }
                }
            }

            return seen.OrderBy(p => p.Key, StringComparer.Ordinal).Select(p => p.Value).ToList();
        }

        private static int ResolutionRank(string resolution) => resolution switch
        {
            "verified" => 2,
            "heuristic" => 1,
            _ => 0,
        };

        private static string EdgeSortKey(EdgeRecord e) => $"{e.Kind}\u001e{e.From.Key}\u001e{e.To.Key}";

        private static string NodeKey(string kind, string qualifiedName, string? relativePath) =>
            $"{kind}\u001f{qualifiedName}\u001f{relativePath ?? string.Empty}";

        internal static string EvidenceKey(EvidenceOut e)
        {
            var span = e.Span is null
                ? string.Empty
                : $"{e.Span.RelativePath}\u001e{e.Span.StartLine}\u001e{e.Span.EndLine}\u001e{e.Span.SourceHash}";
            return $"{e.Kind}\u001e{e.AnalyzerId}\u001e{e.AnalyzerVersion}\u001e{e.Rationale}\u001e{span}";
        }

        private sealed class EdgeRecord
        {
            private readonly Dictionary<string, EvidenceOut> _evidence = new(StringComparer.Ordinal);

            public EdgeRecord(NodeRecord from, NodeRecord to, string kind, string resolution, AmbiguityOut? ambiguity)
            {
                From = from;
                To = to;
                Kind = kind;
                Resolution = resolution;
                Ambiguity = ambiguity;
            }

            public NodeRecord From { get; }
            public NodeRecord To { get; }
            public string Kind { get; }
            public string Resolution { get; private set; }
            public AmbiguityOut? Ambiguity { get; private set; }
            public IReadOnlyCollection<EvidenceOut> Evidence => _evidence.Values;

            public void Upgrade(string resolution, AmbiguityOut? ambiguity)
            {
                Resolution = resolution;
                Ambiguity = ambiguity;
            }

            public bool HasEvidence(EvidenceOut evidence) => _evidence.ContainsKey(GraphAssembler.EvidenceKey(evidence));

            public void AddEvidence(EvidenceOut evidence)
            {
                var key = GraphAssembler.EvidenceKey(evidence);
                if (!_evidence.ContainsKey(key))
                {
                    _evidence.Add(key, evidence);
                }
            }

            public EdgeOut ToOut() => new()
            {
                Kind = Kind,
                From = From.Ref,
                To = To.Ref,
                Resolution = Resolution,
                Evidence = _evidence.Values.OrderBy(GraphAssembler.EvidenceKey, StringComparer.Ordinal).ToList(),
                Ambiguity = Ambiguity,
            };
        }
    }

    /* ------------------------------------------------------------------ */
    /* Kanıt ve node bildirim aralıkları (span)                            */
    /* ------------------------------------------------------------------ */

    private static EvidenceOut SpanEvidence(SourceEntry entry, SyntaxNode node, string kind, string rationale)
    {
        var lineSpan = entry.Tree.GetLineSpan(node.Span);
        return new EvidenceOut
        {
            Kind = kind,
            Span = new SpanOut
            {
                RelativePath = entry.RelativePath,
                StartLine = lineSpan.StartLinePosition.Line + 1,
                EndLine = lineSpan.EndLinePosition.Line + 1,
                SourceHash = entry.SourceHash,
            },
            AnalyzerId = ProtocolConstants.AnalyzerId,
            AnalyzerVersion = ProtocolConstants.AnalyzerVersion,
            Rationale = rationale,
        };
    }

    /**
     * Records the declaration line range on a symbol node (PROTOCOL.md "Node
     * fields": optional `span`) and returns the record. It is the Roslyn
     * `GetLineSpan` of the declaration syntax — the same range as the node's
     * CONTAINS `ast-span` evidence (attribute lists included, leading trivia such
     * as XML doc comments excluded). A node declared more than once in one file
     * (method overloads, two `partial` declarations of a type) gets the smallest
     * range that covers every declaration, so the result does not depend on
     * visit order. Declaration nodes (AddContains) and Endpoint nodes reach this
     * path; File and UnknownExternal nodes never carry a span.
     */
    private static NodeRecord WithDeclarationSpan(NodeRecord record, SourceEntry entry, SyntaxNode declaration)
    {
        var lineSpan = entry.Tree.GetLineSpan(declaration.Span);
        var startLine = lineSpan.StartLinePosition.Line + 1;
        var endLine = lineSpan.EndLinePosition.Line + 1;
        var current = record.Node.Span;
        record.Node.Span = current is null
            ? new NodeSpanOut { StartLine = startLine, EndLine = endLine }
            : new NodeSpanOut
            {
                StartLine = Math.Min(current.StartLine, startLine),
                EndLine = Math.Max(current.EndLine, endLine),
            };
        return record;
    }

    /**
     * Span of a node derived from a resolved call target (DeriveRecord): a symbol
     * of the analysis set that the declaration walk does not register, such as a
     * local function inside a method. The span is taken from the symbol's own
     * declaring syntax in the node's file (every declaring reference in that
     * file, widened), never from the call site. Symbols outside the analysis set
     * (relativePath null → UnknownExternal) get none. A Function/Method node also
     * keeps those declarations for AttachCyclomatic.
     */
    private static NodeRecord WithSymbolDeclarationSpan(
        NodeRecord record,
        IReadOnlyList<SourceEntry> entries,
        ISymbol symbol,
        string? relativePath)
    {
        if (relativePath is null || record.Node.RelativePath != relativePath)
        {
            return record;
        }

        foreach (var reference in symbol.DeclaringSyntaxReferences)
        {
            foreach (var entry in entries)
            {
                if (entry.RelativePath == relativePath && entry.Tree.Equals(reference.SyntaxTree))
                {
                    var declaration = reference.GetSyntax();
                    WithDeclarationSpan(record, entry, declaration);
                    if (CarriesCyclomatic(record.Node.Kind))
                    {
                        record.Declarations.Add(declaration);
                    }
                }
            }
        }

        return record;
    }

    /* ------------------------------------------------------------------ */
    /* Emitted text bounds (security findings F9 and F29)                  */
    /* ------------------------------------------------------------------ */

    /**
     * Upper bound of every name the worker copies out of the source text:
     * qualified names (namespace prefixes, types, members, symbol display
     * names), call texts of unresolved calls, base-type texts, route paths and
     * ambiguity candidates. Real code stays far below it, so its names are
     * emitted unchanged; a longer text is cut by CapText.
     */
    private const int MaxEmittedTextLength = 1024;

    /** Length of the `~<16 hex>` suffix CapText appends. */
    private const int CappedSuffixLength = 17;

    /** Ambiguity candidates listed per call site (the remaining ones are counted in the reason). */
    private const int MaxAmbiguityCandidates = 64;

    /**
     * Response size budget, in characters of the serialized response line
     * (security finding F9): every node, edge, evidence record (counted twice:
     * in its edge and in the top-level evidence list), warning and compiler
     * diagnostic is charged with its exact JSON length (SerializedLength), plus
     * the envelope and a reserve for node spans set after admission. Names are
     * capped, but one capped prefix is still repeated in every member below it
     * and short names carry the same per-record overhead, so the total needs its
     * own bound. 60M leaves 7M of headroom below the C# adapter's default
     * response cap (64 x 1024 x 1024 = 67,108,864 characters), so a truncated
     * response is still accepted as "partial" instead of being discarded.
     */
    private const long MaxResponseChars = 60_000_000;

    /** Share of MaxResponseChars compiler diagnostics may use, so a file full of errors leaves room for the graph. */
    private const long MaxDiagnosticResponseChars = 16_000_000;

    /** Reserve on top of the measured empty envelope (coverage digits, array separators). */
    private const long EnvelopeReserveChars = 256;

    /** Upper bound of the `,"span":{"startLine":…,"endLine":…}` a node may get after admission. */
    private const long NodeSpanReserveChars = 56;

    /** Upper bound of the `,"cyclomatic":100000` a Function/Method/Test node gets after admission (AttachCyclomatic). */
    private const long NodeCyclomaticReserveChars = 20;

    /**
     * `text` when it fits MaxEmittedTextLength; otherwise its first characters
     * plus `~` and the first 16 hex digits of the SHA-256 of the whole text.
     * Deterministic, and distinct long texts stay distinct. The cut never
     * splits a surrogate pair.
     */
    private static string CapText(string text)
    {
        if (text.Length <= MaxEmittedTextLength)
        {
            return text;
        }

        var cut = MaxEmittedTextLength - CappedSuffixLength;
        if (char.IsHighSurrogate(text[cut - 1]))
        {
            cut -= 1;
        }

        return string.Concat(text.AsSpan(0, cut), "~", Sha256Hex(text).AsSpan(0, CappedSuffixLength - 1));
    }

    /** `owner.member`, both parts and the result capped. */
    private static string MemberQualifiedName(string owner, string member) =>
        CapText($"{owner}.{CapText(member)}");

    /** At most MaxAmbiguityCandidates capped candidate names; the reason says how many were left out. */
    private static AmbiguityOut BoundedAmbiguity(IReadOnlyList<ISymbol> candidates, string reason)
    {
        var listed = candidates.Take(MaxAmbiguityCandidates).Select(s => CapText(s.ToDisplayString())).ToList();
        return new AmbiguityOut
        {
            Candidates = listed,
            Reason = candidates.Count > listed.Count
                ? $"{reason} Only the first {listed.Count.ToString(CultureInfo.InvariantCulture)} of {candidates.Count.ToString(CultureInfo.InvariantCulture)} candidates are listed."
                : reason,
        };
    }

    /** Length of `value` serialized exactly as in the response line (same options, so escaping included). */
    private static long SerializedLength<T>(T value) => JsonSerializer.Serialize(value, ProtocolJson.Options).Length;

    /** A node in the `nodes` array: its JSON, the separator and the span reserve. */
    private static long NodeResponseChars(NodeOut node) =>
        SerializedLength(node) + 1 + NodeSpanReserveChars + (CarriesCyclomatic(node.Kind) ? NodeCyclomaticReserveChars : 0);

    /** A new edge in the `edges` array without its evidence (charged per record, EvidenceResponseChars). */
    private static long EdgeResponseChars(string kind, NodeRecord from, NodeRecord to, string resolution, AmbiguityOut? ambiguity) =>
        SerializedLength(new EdgeOut
        {
            Kind = kind,
            From = from.Ref,
            To = to.Ref,
            Resolution = resolution,
            Ambiguity = ambiguity,
        }) + 1;

    /** One evidence record: in its edge and again in the top-level `evidence` list. */
    private static long EvidenceResponseChars(EvidenceOut evidence) => 2L * (SerializedLength(evidence) + 1);

    /** Adds a diagnostic that is always emitted and charges it (F9). */
    private static void AddMandatoryDiagnostic(List<DiagnosticOut> diagnostics, GraphAssembler assembler, DiagnosticOut diagnostic)
    {
        diagnostics.Add(diagnostic);
        assembler.ChargeMandatory(SerializedLength(diagnostic) + 1);
    }

    /** Adds a warning that is always emitted (not de-duplicated, like before) and charges it (F9). */
    private static void AddMandatoryWarning(GraphAssembler assembler, string message)
    {
        assembler.Warnings.Add(message);
        assembler.ChargeMandatory(SerializedLength(message) + 1);
    }
}
