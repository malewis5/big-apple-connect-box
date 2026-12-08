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

// uploadLimit is the largest outbox file sent, and the most the fleet page
// takes. The measuring account's files are a few kilobytes; a larger one
// is left for it to drop.
const uploadLimit = 512 << 10

// UploadOutbox sends each file in outboxDir to the fleet page at uploadURL,
// oldest first, signed with the box's key in dir. A file is deleted only
// once the page has kept it (200 or 204). A box the page has not been told
// to trust yet is answered 202 or 403 and nothing of it is kept, so every
// file stays and the rest are not sent. Another file the page refuses
// stays too, and the rest are still sent; trouble reaching the page stops
// it. With no address nothing is sent. A failure is counted in dir's
// diag.json.
func UploadOutbox(dir, outboxDir, uploadURL string) error {
	err := uploadOutbox(dir, outboxDir, uploadURL)
	note(dir, "upload", err)
	return err
}

func uploadOutbox(dir, outboxDir, uploadURL string) error {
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
		case status == http.StatusAccepted || status == http.StatusForbidden:
			// Not approved: the rest would be refused the same way.
			return errors.Join(errs...)
		case err != nil:
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// upload sends the plain file at path, deletes it once the page has kept
// it (200 or 204), and returns the page's status. Keeping f open until
// remove finishes prevents the filesystem from reusing the inode if the
// file is unlinked and replaced while it is being sent. A status of 0
// means the page wasn't asked.
func upload(dir, path, uploadURL string) (int, error) {
	f, sent, err := openRegular(path)
	if err != nil {
		return -1, err // gone, unreadable or not a file: no fault of the page
	}
	defer f.Close()
	body, err := io.ReadAll(io.LimitReader(f, uploadLimit+1))
	if err != nil {
		return -1, err
	}
	if len(body) > uploadLimit {
		return -1, fmt.Errorf("%s: larger than %d bytes", filepath.Base(path), uploadLimit)
	}
	status, err := post(dir, uploadURL, "application/gzip", body)
	if err != nil {
		if status != 0 {
			err = fmt.Errorf("%s: %w", filepath.Base(path), err)
		}
		return status, err
	}
	if status == http.StatusAccepted {
		return status, nil
	}
	return status, remove(path, sent)
}

// remove deletes the file at path once the page has kept it, but only if
// it is still the file that was sent: the measuring account may have put
// another under that name since.
func remove(path string, sent os.FileInfo) error {
	there, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !os.SameFile(there, sent) {
		return fmt.Errorf("%s: replaced while it was sent; left for the next wake", filepath.Base(path))
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
