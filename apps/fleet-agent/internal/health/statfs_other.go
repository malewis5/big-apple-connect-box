//go:build !linux && !darwin

package health

import (
	"errors"
	"fmt"
)

func statfsAvailableBytes(path string) (int64, error) {
	return 0, fmt.Errorf("statfs %q: %w", path, errors.ErrUnsupported)
}
