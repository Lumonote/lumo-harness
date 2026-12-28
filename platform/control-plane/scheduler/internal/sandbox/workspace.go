package sandbox

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	projectArchiveLimit = 4 << 20
	projectTreeLimit    = 1024
)

func validProjectPath(name string) bool {
	if len(name) == 0 || len(name) > 384 || !utf8.ValidString(name) ||
		strings.Count(name, "/") >= 24 || strings.ContainsAny(name, `\:*?"<>|`) {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		if len(part) == 0 || len(part) > 255 || part[0] == ' ' || strings.HasSuffix(part, " ") || strings.HasSuffix(part, ".") {
			return false
		}
	}
	for _, r := range name {
		if !unicode.IsPrint(r) {
			return false
		}
	}
	return true
}

func decodeProjectArchive(encoded string) (string, error) {
	if len(encoded) == 0 || len(encoded) > base64.StdEncoding.EncodedLen(projectArchiveLimit) ||
		strings.ContainsAny(encoded, "\r\n") {
		return "", ErrInvalid
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(raw) > projectArchiveLimit {
		return "", ErrInvalid
	}
	return string(raw), nil
}

// ZIP contents are processed only in the sandbox. The host stores opaque
// archive bytes and never unpacks project paths on a gateway filesystem.
func workspaceAction(ctx context.Context, runner toolRunner, store snapshotStore, owner Owner, p Profile, id string, r Request) (any, error) {
	if !owner.valid() || !p.projectWorkspace() {
		return nil, ErrDenied
	}
	if !dockerName.MatchString(id) || runner == nil {
		return nil, ErrInvalid
	}
	action := r.Action
	var stdin string
	var limit int
	switch action {
	case "tree":
		limit = projectTreeLimit * 400
	case "read_file", "write_file":
		if !validProjectPath(r.Filename) {
			return nil, ErrInvalid
		}
		stdin = r.Filename + "\n"
		if action == "write_file" {
			if r.Text == nil || !validFileText(*r.Text) {
				return nil, ErrInvalid
			}
			stdin += *r.Text
		} else {
			limit = fileTextLimit
		}
	case "import_zip":
		var err error
		stdin, err = decodeProjectArchive(r.Archive)
		if err != nil {
			return nil, err
		}
	case "snapshot", "restore":
		if store.dir == "" || !pinnedSnapshotImage.MatchString(p.Image) {
			return nil, ErrDenied
		}
		if action == "restore" {
			var err error
			stdin, err = store.load(ctx, owner, p, r.Snapshot)
			if err != nil {
				return nil, err
			}
			action = "import_zip"
		} else {
			action = "export_zip"
			limit = projectArchiveLimit
		}
	case "export_zip":
		limit = projectArchiveLimit
	default:
		return nil, ErrInvalid
	}
	argv := []string{"python3", "-I", "-B", "-X", "utf8", "-c", workspaceScript, action}
	out, err := runner.RunTool(ctx, id, argv, stdin, max(limit+3, len("invalid")))
	if ctx.Err() != nil {
		return nil, ErrTimeout
	}
	if err != nil {
		return nil, ErrRuntime
	}
	if out == "invalid" {
		return nil, ErrInvalid
	}
	data, ok := strings.CutPrefix(out, "ok:")
	if !ok || len(data) > limit {
		return nil, ErrRuntime
	}
	switch r.Action {
	case "tree":
		var files []string
		if json.Unmarshal([]byte(data), &files) != nil || files == nil || len(files) > projectTreeLimit {
			return nil, ErrRuntime
		}
		for _, name := range files {
			if !validProjectPath(name) {
				return nil, ErrRuntime
			}
		}
		return map[string][]string{"files": files}, nil
	case "read_file":
		if !validFileText(data) {
			return nil, ErrInvalid
		}
		return map[string]string{"text": data}, nil
	case "write_file":
		return map[string]bool{"written": true}, nil
	case "import_zip":
		return map[string]bool{"imported": true}, nil
	case "restore":
		return nil, nil
	case "snapshot", "export_zip":
		if !strings.HasPrefix(data, "PK\x03\x04") && !strings.HasPrefix(data, "PK\x05\x06") {
			return nil, ErrRuntime
		}
		if r.Action == "snapshot" {
			token, err := store.save(ctx, owner, p, data)
			if err != nil {
				return nil, err
			}
			return map[string]string{"snapshot": token, "expires_at": time.Now().Add(store.ttl).UTC().Format(time.RFC3339)}, nil
		}
		return map[string]string{"archive": base64.StdEncoding.EncodeToString([]byte(data))}, nil
	}
	return nil, ErrInvalid
}
