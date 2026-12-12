package analyze

import "testing"

func TestTestMainGoDeferAndShortCircuit(t *testing.T) {
	runCase := func(mainBody string) Result {
		return modRun(
			file("s/s.go", "package s\n\nfunc Helper() int { return 1 }\n"),
			file("s/s_test.go", "package s\n\nimport (\n\t\"os\"\n\t\"testing\"\n)\n\nfunc run(m *testing.M) int { return m.Run() }\nfunc cleanup() {}\n\n"+mainBody+"\nfunc TestAlpha(t *testing.T) { _ = Helper() }\n"),
		)
	}

	cases := []struct {
		name      string
		main      string
		wantTests string
	}{
		{
			name:      "short-circuit false && m.Run",
			main:      "func TestMain(m *testing.M) {\n\tif false && m.Run() == 0 {\n\t}\n}\n",
			wantTests: "",
		},
		{
			name:      "short-circuit cond && m.Run",
			main:      "func TestMain(m *testing.M) {\n\tif os.Getenv(\"RUN\") != \"\" && m.Run() == 0 {\n\t}\n}\n",
			wantTests: "",
		},
		{
			name:      "short-circuit true || m.Run",
			main:      "func TestMain(m *testing.M) {\n\tif true || m.Run() == 0 {\n\t}\n}\n",
			wantTests: "",
		},
		{
			name:      "assignment short-circuit false && m.Run",
			main:      "func TestMain(m *testing.M) {\n\t_ = false && m.Run() == 0\n}\n",
			wantTests: "",
		},
		{
			name:      "switch tag short-circuit",
			main:      "func TestMain(m *testing.M) {\n\tswitch true || m.Run() == 0 {\n\tcase true:\n\t}\n}\n",
			wantTests: "",
		},
		{
			name:      "go m.Run",
			main:      "func TestMain(m *testing.M) {\n\tgo m.Run()\n}\n",
			wantTests: "",
		},
		{
			name:      "defer m.Run",
			main:      "func TestMain(m *testing.M) {\n\tdefer m.Run()\n}\n",
			wantTests: "",
		},
		{
			name:      "go hand-on helper",
			main:      "func TestMain(m *testing.M) {\n\tgo run(m)\n}\n",
			wantTests: "",
		},
		{
			name:      "defer hand-on helper",
			main:      "func TestMain(m *testing.M) {\n\tdefer run(m)\n}\n",
			wantTests: "",
		},
		{
			name:      "short-circuit hand-on helper",
			main:      "func TestMain(m *testing.M) {\n\tif os.Getenv(\"RUN\") != \"\" && run(m) == 0 {\n\t}\n}\n",
			wantTests: "",
		},
		{
			name:      "unconditional LHS of &&",
			main:      "func TestMain(m *testing.M) {\n\tif m.Run() == 0 && os.Getenv(\"X\") != \"\" {\n\t}\n}\n",
			wantTests: "s.TestAlpha",
		},
		{
			name:      "unconditional LHS of ||",
			main:      "func TestMain(m *testing.M) {\n\tif m.Run() != 0 || os.Getenv(\"X\") != \"\" {\n\t}\n}\n",
			wantTests: "s.TestAlpha",
		},
		{
			name:      "defer cleanup then unconditional m.Run",
			main:      "func TestMain(m *testing.M) {\n\tdefer cleanup()\n\tos.Exit(m.Run())\n}\n",
			wantTests: "s.TestAlpha",
		},
	}

	for _, tc := range cases {
		res := runCase(tc.main)
		if got := testNames(res); got != tc.wantTests {
			t.Errorf("%s: tests = %q, want %q", tc.name, got, tc.wantTests)
		}
		if tc.wantTests == "" {
			fn := findNodeAt(res.Nodes, "Function", "s.TestAlpha", "s/s_test.go")
			if fn == nil {
				t.Errorf("%s: expected capped TestAlpha as Function node", tc.name)
			} else if _, ok := fn.Attributes["goTestCandidate"].(string); !ok {
				t.Errorf("%s: expected goTestCandidate attribute on capped Function node", tc.name)
			}
			if len(edgesOfKind(res.Edges, EdgeTests)) != 0 {
				t.Errorf("%s: expected zero TESTS edges when TestMain is not unconditional", tc.name)
			}
		}
	}
}
