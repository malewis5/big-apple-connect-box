package update

import (
	"testing"
	"time"
)

// Rollback goes back to what ran before, here the factory program, and the
// version it left is not installed again.
func TestRollback(t *testing.T) {
	trusting(t)
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	dir := box(t, "factory", "v0.1.2")
	if err := Rollback(dir); err == nil {
		t.Error("rolled back before any update")
	}
	if err := Run(dir, Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "v0.1.2")
	if err := Rollback(dir); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "factory")
	if err := Rollback(dir); err == nil {
		t.Error("rolled back twice")
	}

	s := readState(dir)
	s.LastCheck = time.Time{}
	s.write(dir)
	if err := Run(dir, Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "factory")
	if got := readState(dir).LastResult; got != "skipped" {
		t.Errorf("last result %q, want skipped", got)
	}
}
