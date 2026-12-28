package sandbox

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func projectProfile() Profile {
	return Profile{ID: "project-dev", Language: "project", Workspace: "scratch", Image: "dev@sha256:" + strings.Repeat("a", 64)}
}

// Exercise the same fixed helper via the Docker adapter. The CLI fixture
// confines each simulated resident to its own disposable working directory.
func projectFixture(t *testing.T) (Docker, string) {
	t.Helper()
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("requires POSIX python3")
	}
	d, _ := fakeDocker(t, `test "$1" = exec
test "$4" = --workdir=/work
shift 5
test "$1" = python3
test "$2" = -I
cd "$dir/work"
exec "$@"`)
	work := filepath.Join(filepath.Dir(d.Binary), "work")
	if err := os.Mkdir(work, 0700); err != nil {
		t.Fatal(err)
	}
	return d, work
}

func TestWorkspacePaths(t *testing.T) {
	for _, name := range []string{".env", "src/lib-v2/test.go", "项目文件/新 文本.txt", ".github/workflows/ci.yml", "a..b"} {
		if !validProjectPath(name) {
			t.Fatalf("rejected %q", name)
		}
	}
	for _, name := range []string{"", "/file", ".", "..", "./x", "a/../b", "a//b", "a/b/", "C:/work", "a\\b", "a/ trailing", "a/b.", "a/\x00b", "a/line\n", "\xff", strings.Repeat("a/", 24) + "a", strings.Repeat("a", 256)} {
		if validProjectPath(name) {
			t.Fatalf("accepted %q", name)
		}
	}
}

func TestWorkspaceFileAndArchiveRoundTrip(t *testing.T) {
	ctx := t.Context()
	source, work := projectFixture(t)
	target, restored := projectFixture(t)
	profile := projectProfile()
	name, text := "项目/src/hello world.txt", "hello"
	call := func(r Request) any {
		t.Helper()
		out, err := workspaceAction(ctx, source, snapshotStore{}, firstOwner, profile, testContainer, r)
		if err != nil {
			t.Fatalf("%s: %v", r.Action, err)
		}
		return out
	}
	call(Request{Action: "write_file", Filename: name, Text: &text})
	if err := os.Chmod(filepath.Join(work, name), 0700); err != nil {
		t.Fatal(err)
	}
	text = "  保留空白和换行\n\n"
	call(Request{Action: "write_file", Filename: name, Text: &text})
	if call(Request{Action: "read_file", Filename: name}).(map[string]string)["text"] != text {
		t.Fatal("overwrite")
	}
	if list := call(Request{Action: "tree"}).(map[string][]string)["files"]; len(list) != 1 || list[0] != name {
		t.Fatal(list)
	}
	if err := os.Mkdir(filepath.Join(work, "empty"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "raw.bin"), []byte{0, 255}, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := workspaceAction(ctx, source, snapshotStore{}, firstOwner, profile, testContainer, Request{Action: "read_file", Filename: "raw.bin"}); err != ErrInvalid {
		t.Fatal(err)
	}
	archive := call(Request{Action: "export_zip"}).(map[string]string)["archive"]
	if _, err := workspaceAction(ctx, target, snapshotStore{}, firstOwner, profile, testContainer, Request{Action: "import_zip", Archive: archive}); err != nil {
		t.Fatal(err)
	}
	for file, want := range map[string]string{name: text, "raw.bin": "\x00\xff"} {
		got, err := os.ReadFile(filepath.Join(restored, file))
		if err != nil || string(got) != want {
			t.Fatalf("round trip %s: %v", file, err)
		}
	}
	if info, err := os.Stat(filepath.Join(restored, name)); err != nil || info.Mode().Perm() != 0700 {
		t.Fatal("executable bit lost")
	}
	if info, err := os.Stat(filepath.Join(restored, "empty")); err != nil || !info.IsDir() {
		t.Fatal("lost empty directory")
	}
}

func fixtureArchive(t *testing.T, names ...string) string {
	t.Helper()
	var buf bytes.Buffer
	z := zip.NewWriter(&buf)
	for _, name := range names {
		h := &zip.FileHeader{Name: name, Method: zip.Deflate}
		if name == "symlink" {
			h.SetMode(os.ModeSymlink | 0777)
		}
		f, err := z.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		content := "changed"
		if name == "expanded" {
			content = strings.Repeat("x", 16<<20+1)
		}
		if _, err := f.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestWorkspaceRejectsUnsafePathsLinksAndArchivesBeforeWriting(t *testing.T) {
	d, work := projectFixture(t)
	sibling := filepath.Join(filepath.Dir(work), "sibling")
	if err := os.Mkdir(sibling, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(sibling, filepath.Join(work, "outside")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "original"), []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(filepath.Join(work, "original"), filepath.Join(work, "alias")); err != nil {
		t.Fatal(err)
	}
	text := "new"
	reject := func(r Request) {
		t.Helper()
		if result, err := workspaceAction(t.Context(), d, snapshotStore{}, firstOwner, projectProfile(), testContainer, r); !errors.Is(err, ErrInvalid) || result != nil {
			t.Fatalf("wanted invalid %s; got %v", r.Action, err)
		}
	}
	for _, name := range []string{"outside/file", "outside", "alias"} {
		reject(Request{Action: "read_file", Filename: name})
		reject(Request{Action: "write_file", Filename: name, Text: &text})
	}
	reject(Request{Action: "export_zip"})
	reject(Request{Action: "tree"})
	if err := os.Remove(filepath.Join(work, "alias")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"../bad", "/abs", "foo/../../bad", "outside/file", "symlink", "expanded", "original", "original/sub", "file\x00hidden", "a\\b"} {
		reject(Request{Action: "import_zip", Archive: fixtureArchive(t, "original", name)})
	}
	for _, archive := range []string{"%%", "bm90IGEgemlw", base64.StdEncoding.EncodeToString(make([]byte, projectArchiveLimit+1))} {
		reject(Request{Action: "import_zip", Archive: archive})
	}
	if data, err := os.ReadFile(filepath.Join(work, "original")); err != nil || string(data) != "keep" {
		t.Fatal("invalid ZIP changed an earlier member")
	}
	if entries, err := os.ReadDir(sibling); err != nil || len(entries) != 0 {
		t.Fatal("escaped workspace")
	}
}
