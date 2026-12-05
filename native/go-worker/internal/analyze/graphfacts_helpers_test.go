package analyze

import "testing"

// file builds a SourceFile whose hash is derived from its path (tests only).
func file(path, content string) SourceFile {
	return SourceFile{RelativePath: path, Content: content, SourceHash: "hash-" + path}
}

func goMod(path, modulePath string) ModuleFile {
	return ModuleFile{RelativePath: path, Content: "module " + modulePath + "\n\ngo 1.22\n"}
}

func findNodeAt(nodes []Node, kind, qname, relPath string) *Node {
	for i := range nodes {
		n := &nodes[i]
		if n.Kind == kind && n.QualifiedName == qname && n.RelativePath == relPath {
			return n
		}
	}
	return nil
}

func countNodes(nodes []Node, kind string) int {
	total := 0
	for _, n := range nodes {
		if n.Kind == kind {
			total++
		}
	}
	return total
}

// findEdgeOfKind matches kind + endpoint qualified names (any path).
func findEdgeOfKind(edges []Edge, kind, fromQname, toQname string) *Edge {
	for i := range edges {
		e := &edges[i]
		if e.Kind == kind && e.From.QualifiedName == fromQname && e.To.QualifiedName == toQname {
			return e
		}
	}
	return nil
}

// findEdgeFull matches kind, endpoint kinds, names and paths.
func findEdgeFull(edges []Edge, kind string, from, to NodeRef) *Edge {
	for i := range edges {
		e := &edges[i]
		if e.Kind == kind && e.From == from && e.To == to {
			return e
		}
	}
	return nil
}

func edgesOfKind(edges []Edge, kind string) []Edge {
	var out []Edge
	for _, e := range edges {
		if e.Kind == kind {
			out = append(out, e)
		}
	}
	return out
}

func mustEdge(t *testing.T, edges []Edge, kind, fromQname, toQname, resolution string) *Edge {
	t.Helper()
	e := findEdgeOfKind(edges, kind, fromQname, toQname)
	if e == nil {
		t.Fatalf("expected %s edge %s -> %s, got none (edges of that kind: %v)", kind, fromQname, toQname, summarize(edgesOfKind(edges, kind)))
	}
	if e.Resolution != resolution {
		t.Fatalf("%s %s -> %s: expected resolution %q, got %q", kind, fromQname, toQname, resolution, e.Resolution)
	}
	return e
}

func summarize(edges []Edge) []string {
	out := make([]string, 0, len(edges))
	for _, e := range edges {
		out = append(out, e.From.QualifiedName+"->"+e.To.QualifiedName+"("+e.Resolution+")")
	}
	return out
}
