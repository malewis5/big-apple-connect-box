package update

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
)

// uploadLimit is the largest outbox file sent. The measuring account's
// files are a few kilobytes; a larger one is left for it to drop.
const uploadLimit = 1 << 20

// UploadOutbox sends each file in outboxDir to the fleet page at uploadURL,
// oldest first, signed with the box's key in dir. A file is deleted only
// once the page has kept it (200 or 204). The page answers 202 to a box it
// has not been told to trust yet, and keeps nothing from it, so every file
// stays and the rest are not sent. A file the page refuses stays too, and
// the rest are still sent; trouble reaching the page stops it. With no
// address nothing is sent.
func UploadOutbox(dir, outboxDir, uploadURL string) error {
	if uploadURL == "" {
		return nil
	}
	// Names start with the time in Unix milliseconds, all the same length,
	// so their order is the order they were written in.
	names, err := filepath.Glob(filepath.Join(outboxDir, "*.json.gz"))
	if err != nil {
		return err
	}
	sort.Strings(names)
	var errs []error
	for _, name := range names {
		status, err := upload(dir, name, uploadURL)
		switch {
		case status == 0 && err != nil:
			// The page wasn't reached: the rest wouldn't be either.
			return errors.Join(append(errs, err)...)
		case err != nil:
			errs = append(errs, err)
		case status == http.StatusAccepted:
			return errors.Join(errs...)
		default:
			if err := os.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

// upload sends the file at path and returns the page's answer. A status of
// 0 means the page wasn't asked.
func upload(dir, path, uploadURL string) (int, error) {
	f, err := os.Open(path)
	if err != nil {
		return -1, err // gone or unreadable: no fault of the page
	}
	body, err := io.ReadAll(io.LimitReader(f, uploadLimit+1))
	f.Close()
	if err != nil {
		return -1, err
	}
	if len(body) > uploadLimit {
		return -1, fmt.Errorf("%s: larger than %d bytes", filepath.Base(path), uploadLimit)
	}
	status, err := post(dir, uploadURL, "application/gzip", body)
	if err != nil && status != 0 {
		err = fmt.Errorf("%s: %w", filepath.Base(path), err)
	}
	return status, err
}
