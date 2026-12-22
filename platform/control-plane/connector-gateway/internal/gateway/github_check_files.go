package gateway

import (
	"bytes"
	"crypto/sha1" // Git object identity only. Delivery evidence uses SHA-256.
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

// This adapter accepts the same shape as platform-closed-repository-v1.
// Both sides are read from immutable Git objects. Do not trust a diff patch
// (possibly truncated) or a name taken from a mutable branch.
type ciChangedFile struct {
	Path   string `json:"path"`
	Before string `json:"before_sha256"`
	After  string `json:"after_sha256"`
}

type ciObject struct {
	SHA string `json:"sha"`
}

type ciEntry struct {
	Name string `json:"path"`
	SHA  string `json:"sha"`
	Mode string `json:"mode"`
	Type string `json:"type"`
}

var ciFilePath = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9._/-]{0,199}$`)

func ciChanges(api ciRead, base string, pull ciPull, group ciQueueCandidate) ([]ciChangedFile, error) {
	treeRoot := func(sha, parent string) (string, error) {
		var commit struct {
			SHA     string     `json:"sha"`
			Tree    ciObject   `json:"tree"`
			Parents []ciObject `json:"parents"`
		}
		if err := api(base+"/git/commits/"+sha, &commit); err != nil {
			return "", err
		}
		if commit.SHA != sha || !ciCommit.MatchString(commit.Tree.SHA) ||
			(parent != "" && (len(commit.Parents) != 1 || commit.Parents[0].SHA != parent)) {
			return "", fmt.Errorf("CI commit or reviewed parent mismatch")
		}
		if sha == group.SHA && (len(commit.Parents) < 1 || len(commit.Parents) > 2 || commit.Parents[0].SHA != group.Base) {
			return "", fmt.Errorf("CI merge group parent mismatch")
		}
		return commit.Tree.SHA, nil
	}
	rootBefore, err := treeRoot(pull.Base.SHA, "")
	if err != nil {
		return nil, err
	}
	rootAfter, err := treeRoot(pull.Head.SHA, pull.Base.SHA)
	if err != nil {
		return nil, err
	}
	var rootGroup string
	if group.SHA != "" {
		if err := ciQueueBase(api, base, pull.Base.SHA, group.Base); err != nil {
			return nil, err
		}
		rootGroup, err = treeRoot(group.SHA, "")
		if err != nil {
			return nil, err
		}
	}

	files := []ciChangedFile{}
	paths := map[string]bool{}
	var walk func(string, string, string, string) error
	walk = func(path, before, after, combined string) error {
		left, err := ciTree(api, base, before)
		if err != nil {
			return err
		}
		right, err := ciTree(api, base, after)
		if err != nil {
			return err
		}
		if len(left) != len(right) {
			return fmt.Errorf("CI added or deleted files")
		}
		// Keep the frozen file list scoped to the original PR. Other queued
		// changes must leave those blobs and the protected workflow tree intact.
		candidate := right
		if combined != "" && combined != after {
			candidate, err = ciTree(api, base, combined)
			if err != nil {
				return err
			}
			if path == "" && candidate[".github"] != left[".github"] {
				return fmt.Errorf("CI merge group modifies protected workflow definitions")
			}
		}
		for _, old := range left {
			next, ok := right[old.Name]
			if !ok || old.Type != next.Type || old.Mode != next.Mode {
				return fmt.Errorf("CI rename or mode change")
			}
			if old.SHA == next.SHA {
				continue
			}
			name := path + old.Name
			if !ciFilePath.MatchString(name) || strings.HasPrefix(old.Name, ".") || strings.EqualFold(old.Name, "hooks") || strings.EqualFold(old.Name, "node_modules") {
				return fmt.Errorf("CI unsupported repository path")
			}
			if old.Type == "tree" {
				var subtree string
				if combined != "" {
					dir, ok := candidate[old.Name]
					if !ok || dir.Type != next.Type || dir.Mode != next.Mode {
						return fmt.Errorf("CI merge group reviewed directory mismatch")
					}
					subtree = dir.SHA
				}
				if err := walk(name+"/", old.SHA, next.SHA, subtree); err != nil {
					return err
				}
				continue
			}
			if candidate[old.Name] != next {
				return fmt.Errorf("CI merge group changed reviewed file")
			}
			if old.Type != "blob" || old.Mode != "100644" || paths[strings.ToLower(name)] || len(files) >= pull.Changed {
				return fmt.Errorf("CI unsupported repository change")
			}
			paths[strings.ToLower(name)] = true
			previous, err := ciBlobHash(api, base, old.SHA)
			if err != nil {
				return err
			}
			updated, err := ciBlobHash(api, base, next.SHA)
			if err != nil {
				return err
			}
			files = append(files, ciChangedFile{Path: name, Before: previous, After: updated})
		}
		return nil
	}
	if err = walk("", rootBefore, rootAfter, rootGroup); err != nil {
		return nil, err
	}
	if len(files) != pull.Changed {
		return nil, fmt.Errorf("CI file coverage mismatch")
	}
	slices.SortFunc(files, func(a, b ciChangedFile) int { return strings.Compare(a.Path, b.Path) })
	return files, nil
}

func gitObjectID(kind string, content []byte) string {
	hash := sha1.New()
	fmt.Fprintf(hash, "%s %d%c", kind, len(content), 0)
	hash.Write(content)
	return hex.EncodeToString(hash.Sum(nil))
}

func ciTree(api ciRead, base, sha string) (map[string]ciEntry, error) {
	var tree struct {
		SHA       string    `json:"sha"`
		Truncated *bool     `json:"truncated"`
		Entries   []ciEntry `json:"tree"`
	}
	if err := api(base+"/git/trees/"+sha, &tree); err != nil {
		return nil, err
	}
	if tree.SHA != sha || tree.Truncated == nil || *tree.Truncated || len(tree.Entries) == 0 || len(tree.Entries) > 4096 {
		return nil, fmt.Errorf("CI incomplete tree")
	}
	entries := make(map[string]ciEntry, len(tree.Entries))
	// The Git Trees API returns entries in Git tree order. Verify the
	// non-recursive listing, including unchanged siblings and file modes.
	var body bytes.Buffer
	for _, entry := range tree.Entries {
		validKind := entry.Type == "tree" && entry.Mode == "040000" || entry.Type == "blob" && (entry.Mode == "100644" || entry.Mode == "100755" || entry.Mode == "120000") || entry.Type == "commit" && entry.Mode == "160000"
		if !validKind || entry.Name == "" || entry.Name == "." || entry.Name == ".." || strings.ContainsAny(entry.Name, "/\x00") || entries[entry.Name].Name != "" || !ciCommit.MatchString(entry.SHA) {
			return nil, fmt.Errorf("CI invalid tree entry")
		}
		entries[entry.Name] = entry
		body.WriteString(strings.TrimPrefix(entry.Mode, "0") + " " + entry.Name)
		body.WriteByte(0)
		raw, _ := hex.DecodeString(entry.SHA)
		body.Write(raw)
	}
	if gitObjectID("tree", body.Bytes()) != sha {
		return nil, fmt.Errorf("CI tree identity mismatch")
	}
	return entries, nil
}

func ciBlobHash(api ciRead, base, sha string) (string, error) {
	var blob struct {
		SHA      string  `json:"sha"`
		Encoding string  `json:"encoding"`
		Content  *string `json:"content"`
		Size     *int    `json:"size"`
	}
	if err := api(base+"/git/blobs/"+sha, &blob); err != nil {
		return "", err
	}
	if blob.SHA != sha || blob.Encoding != "base64" || blob.Content == nil || blob.Size == nil || *blob.Size < 0 || *blob.Size > 3072 {
		return "", fmt.Errorf("CI blob metadata mismatch")
	}
	data, err := base64.StdEncoding.DecodeString(*blob.Content)
	if err != nil || len(data) != *blob.Size || !utf8.Valid(data) || bytes.IndexFunc(data, func(r rune) bool { return r < 32 && r != '\n' && r != '\r' && r != '\t' || r == 127 }) >= 0 || gitObjectID("blob", data) != sha {
		return "", fmt.Errorf("CI blob identity or content mismatch")
	}
	digest := sha256.Sum256(data)
	return hex.EncodeToString(digest[:]), nil
}
