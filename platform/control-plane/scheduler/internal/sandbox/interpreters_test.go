package sandbox

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestExtraInterpreterCommands(t *testing.T) {
	for _, lang := range []string{"sql", "python-check", "html-check", "wat"} {
		args := extraInterpreter(lang)
		if len(args) != 5 || !slices.Equal(args[:4], []string{"python3", "-I", "-B", "-c"}) || args[4] == "" {
			t.Errorf("unexpected %s command", lang)
		}
	}
	for _, lang := range []string{"", "python3", "sql -c", "wat --dir=.", "xml-check"} {
		if extraInterpreter(lang) != nil {
			t.Fatalf("unexpected adapter for %q", lang)
		}
	}
	if !strings.Contains(runWAT, `["wasmtime", "run", "-C", "cache=n", "-"]`) {
		t.Fatal("expected fixed Wasmtime stdin invocation without extra capability grants")
	}
}

// Only built-in, fixed test fixtures are submitted to the adapters here. The
// production path runs the entire adapter inside a gateway-owned container.
func runAdapterFixture(t *testing.T, lang, input string, success bool) string {
	t.Helper()
	args := extraInterpreter(lang)
	python, err := exec.LookPath(args[0])
	if err != nil {
		t.Skip("requires Python 3")
	}
	if lang == "sql" && exec.Command(python, "-I", "-B", "-c", "import sqlite3; assert hasattr(sqlite3.Connection, 'setlimit')").Run() != nil {
		t.Skip("requires Python 3.11+ with sqlite3")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, python, args[1:]...)
	cmd.Dir = t.TempDir()
	cmd.Stdin = strings.NewReader(input)
	out, err := cmd.CombinedOutput()
	if (err == nil) != success || ctx.Err() != nil || strings.Contains(string(out), "Traceback (most recent call last)") {
		t.Fatalf("%s adapter: %v, %s", lang, err, out)
	}
	if files, err := os.ReadDir(cmd.Dir); err != nil || len(files) != 0 {
		t.Fatalf("%s unexpectedly wrote files: %v %v", lang, files, err)
	}
	return string(out)
}

func TestSQLiteExplorer(t *testing.T) {
	out := runAdapterFixture(t, "sql", `
        CREATE TABLE work(id INTEGER PRIMARY KEY, label TEXT, cost INT);
        INSERT INTO work VALUES (1,'send;receive',3),(2,'中文',4); -- embedded ;
        SELECT label, cost AS price FROM work ORDER BY id;
        SELECT COUNT(*) AS rows, SUM(cost) AS total FROM work`, true)
	for _, expected := range []string{"2 row(s) changed", "label\tprice", "send;receive\t3", "中文\t4", "rows\ttotal\n2\t7"} {
		if !strings.Contains(out, expected) {
			t.Errorf("missing %q in %q", expected, out)
		}
	}
	runAdapterFixture(t, "sql", "SELECT * FROM work", false) // each execution is a fresh in-memory database
	out = runAdapterFixture(t, "sql", `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<110) SELECT i FROM n;`, true)
	if !strings.Contains(out, "Showing first 100 rows") || strings.Contains(out, "\n101\n") {
		t.Fatalf("unexpected sample: %q", out)
	}
}

func TestSQLiteExplorerRestrictions(t *testing.T) {
	for _, input := range []string{
		`.read sample.sql`,
		`SELECT 1; ATTACH DATABASE 'other.db' AS other`,
		`ATTACH ':memory:' AS other`,
		`DETACH DATABASE main`,
		`VACUUM INTO 'other.db'`,
		`PRAGMA temp_store=FILE`,
		`SELECT load_extension('optional')`,
		`SELECT readfile('sample.txt')`,
		`CREATE VIRTUAL TABLE test USING fts5(body)`,
	} {
		if out := runAdapterFixture(t, "sql", input, false); !strings.Contains(out, "SQL error:") {
			t.Errorf("unexpected rejection of %q: %q", input, out)
		}
	}
}

func TestCheckPythonCompilesOnly(t *testing.T) {
	out := runAdapterFixture(t, "python-check", `raise RuntimeError("must never run")`, true)
	if !strings.Contains(out, "syntax OK") {
		t.Fatalf("valid Python: %s", out)
	}
	out = runAdapterFixture(t, "python-check", "x=1\nreturn x", false)
	if !strings.Contains(out, "SyntaxError at line 2") {
		t.Fatalf("invalid Python: %s", out)
	}
}

func TestCheckHTMLIsStatic(t *testing.T) {
	out := runAdapterFixture(t, "html-check", `
	<title>Work &amp; tasks</title>
	<h1 id="intro">Hello <em>world</em></h1>
	<a href="https://example.invalid/" id="intro">Link</a>
	<img src="one.png"><img alt="" src="two.png">
	<script>document.write("<h2>hidden</h2><img src='hidden.png'>")</script> `, true)
	var report struct {
		Title    string
		Counts   map[string]int
		Headings []struct {
			Level int
			Text  string
		}
		Duplicates []string `json:"duplicate_ids"`
		Links      []string
	}
	if err := json.Unmarshal([]byte(out), &report); err != nil {
		t.Fatal(err)
	}
	if report.Title != "Work & tasks" || len(report.Headings) != 1 || report.Headings[0].Level != 1 ||
		report.Headings[0].Text != "Hello world" || report.Counts["images_missing_alt"] != 1 ||
		!slices.Equal(report.Duplicates, []string{"intro"}) || !slices.Equal(report.Links, []string{"https://example.invalid/"}) {
		t.Fatalf("unexpected HTML audit: %s", out)
	}
}

func TestWATRejectsNonTextBeforeRuntime(t *testing.T) {
	for _, input := range []string{"\x00asm\x01\x00\x00\x00", "\x7fELF", "(module)\x00", "(module)\xff", "--allow-precompiled"} {
		if out := runAdapterFixture(t, "wat", input, false); !strings.Contains(out, "WebAssembly text") {
			t.Fatalf("unexpected WAT rejection: %s", out)
		}
	}
}

func TestWATRuntime(t *testing.T) {
	if _, err := exec.LookPath("wasmtime"); err != nil {
		t.Skip("requires Wasmtime CLI")
	}
	runAdapterFixture(t, "wat", `;; simple module
	(module (func (export "_start")))`, true)
	runAdapterFixture(t, "wat", "(module (", false)
}
