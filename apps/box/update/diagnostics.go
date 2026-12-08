package update

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"path/filepath"
	"slices"

	"github.com/malewis5/big-apple-connect-box/apps/box/diag"
)

// diagLimit is the largest diagnostics upload the fleet page takes.
const diagLimit = 8 << 10

// note counts err, scrubbed, in the updater's own diag.json. It is best
// effort: a fault that can't be noted is only logged.
func note(dir, subsystem string, err error) {
	if err == nil {
		return
	}
	code, msg, status, exit := diag.Classify(subsystem, err)
	e := diag.Entry{Code: code, Subsystem: subsystem, Message: msg, Site: diag.Site(1), HTTPStatus: status, ExitCode: exit}
	if err := diag.Record(filepath.Join(dir, "diag.json"), now(), e); err != nil {
		log.Printf("diagnostics: %v", err)
	}
}

// UploadDiagnostics sends the faults counted in dir's diag.json and in the
// measuring account's file at outboxDiag to the fleet page at diagURL,
// signed with the box's key, newest first and cut to the page's 8 KB. Once
// the page has kept them (200 or 204), each file loses just the counts it
// gave: faults counted meanwhile, or cut, wait for the next upload. With
// nothing to send, or no address, nothing is sent.
func UploadDiagnostics(dir, outboxDiag, diagURL, version string) error {
	own := filepath.Join(dir, "diag.json")
	mine, theirs := readDiag(own), readDiag(outboxDiag)
	entries := diag.Merge(mine, theirs)
	if diagURL == "" || len(entries) == 0 {
		return nil
	}
	var body []byte
	for ; len(entries) > 0; entries = entries[:len(entries)-1] {
		if body, _ = json.Marshal(diag.Payload{Version: version, Entries: entries}); len(body) <= diagLimit {
			break
		}
	}
	status, err := post(dir, diagURL, "application/json", body)
	if err != nil || (status != http.StatusOK && status != http.StatusNoContent) {
		return err // 202: not approved yet, so keep them
	}
	return errors.Join(diag.Ack(own, sentOf(mine, entries), readDiag), diag.Ack(outboxDiag, sentOf(theirs, entries), readDiag))
}

// sentOf keeps the entries of list whose (Code, Site) went out in sent.
func sentOf(list, sent []diag.Entry) []diag.Entry {
	return slices.DeleteFunc(list, func(e diag.Entry) bool {
		return !slices.ContainsFunc(sent, func(s diag.Entry) bool { return s.Code == e.Code && s.Site == e.Site })
	})
}

// readDiag reads a diag.json like the outbox files: only a plain file, so
// the measuring account can't point the updater at a pipe or a link.
func readDiag(path string) []diag.Entry {
	f, _, err := openRegular(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	var list []diag.Entry
	if json.NewDecoder(io.LimitReader(f, 64<<10)).Decode(&list) != nil {
		return nil
	}
	return diag.Merge(nil, list)
}
