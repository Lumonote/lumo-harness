//go:build !linux && !darwin

package sandbox

import (
	"context"
	"os"
)

// Fail closed where the required file ownership and locking checks are unavailable.
func snapshotOwned(os.FileInfo) bool                          { return false }
func openSnapshot(string) (*os.File, error)                   { return nil, ErrDenied }
func lockSnapshots(context.Context, string) (*os.File, error) { return nil, ErrDenied }
