//go:build linux || darwin

package health

import (
	"fmt"
	"math"

	"golang.org/x/sys/unix"
)

func statfsAvailableBytes(path string) (int64, error) {
	var st unix.Statfs_t
	if err := unix.Statfs(path, &st); err != nil {
		return 0, fmt.Errorf("statfs %q: %w", path, err)
	}
	if st.Bsize <= 0 {
		return 0, fmt.Errorf("statfs %q: invalid block size %d", path, st.Bsize)
	}
	bsize := uint64(st.Bsize)
	bavail := uint64(st.Bavail)
	if bavail > uint64(math.MaxInt64)/bsize {
		return math.MaxInt64, nil
	}
	return int64(bavail * bsize), nil
}
