package sandbox

import (
	"context"
	"regexp"
	"strings"
	"unicode/utf8"
)

const fileTextLimit = 32 << 10

var fileNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$`)

func validFileName(name string) bool {
	return fileNamePattern.MatchString(name)
}

func validFileText(text string) bool {
	return len(text) <= fileTextLimit && utf8.ValidString(text) && !strings.ContainsRune(text, 0)
}

// The working directory is the container's /work tmpfs. Isolated Python
// ignores user modules there. Only the validated filename reaches argv.
// Expected file errors have their own reply so a CLI or interpreter failure
// (including a missing Python installation) can never look like an empty file.
const fileScript = `import errno, os, stat, sys

def invalid():
    sys.stdout.buffer.write(b"invalid")
    sys.exit(0)

limit = 32768
data = b""
flags = os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY
if writing:
    data = sys.stdin.buffer.read(limit + 1)
    if len(data) > limit or b"\0" in data:
        invalid()
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        invalid()
    flags |= os.O_WRONLY | os.O_CREAT | os.O_EXCL
else:
    flags |= os.O_RDONLY

directory = os.open(".", os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
try:
    fd = os.open(sys.argv[1], flags, 0o600, dir_fd=directory)
except OSError as e:
    if e.errno in (errno.ENOENT, errno.EEXIST, errno.ELOOP, errno.EISDIR,
                   errno.ENXIO, errno.ENODEV, errno.EACCES, errno.EPERM):
        invalid()
    raise
finally:
    os.close(directory)

info = os.fstat(fd)
if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
    invalid()
with os.fdopen(fd, "wb" if writing else "rb") as f:
    if writing:
        f.write(data)
        data = b""
    else:
        data = f.read(limit + 1)
        if len(data) > limit:
            invalid()
sys.stdout.buffer.write(b"ok:" + data)
`

func (d Docker) WriteFile(ctx context.Context, id, name, text string) error {
	if !validFileText(text) {
		return ErrInvalid
	}
	_, err := d.file(ctx, id, name, text, true)
	return err
}

func (d Docker) ReadFile(ctx context.Context, id, name string) (string, error) {
	return d.file(ctx, id, name, "", false)
}

func (d Docker) file(ctx context.Context, id, name, text string, writing bool) (string, error) {
	return runFile(ctx, d, id, name, text, writing)
}

func runFile(ctx context.Context, d toolRunner, id, name, text string, writing bool) (string, error) {
	if !dockerName.MatchString(id) || !validFileName(name) || (writing && !validFileText(text)) {
		return "", ErrInvalid
	}
	script := "writing = False\n" + fileScript
	if writing {
		script = "writing = True\n" + fileScript
	}
	reply, err := d.RunTool(ctx, id, []string{"python3", "-I", "-B", "-c", script, name}, text, dockerMaxOutput)
	if err != nil {
		return "", ErrRuntime
	}

	if reply == "invalid" {
		return "", ErrInvalid
	}
	data, ok := strings.CutPrefix(reply, "ok:")
	if !ok || (writing && data != "") {
		return "", ErrRuntime
	}
	if !validFileText(data) {
		return "", ErrInvalid
	}
	return data, nil
}
