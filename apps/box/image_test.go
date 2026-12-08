package main

import (
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// TestImageChecksMatchDeploy keeps image/test.sh in step with what the image
// is built from. Each line that script greps the image for must be a whole
// line of a file in deploy/, which install.sh copies as they are, or one
// that image/build.sh writes. The script itself runs only in a release,
// after the tag is made, so a line changed here and not there would
// otherwise first fail then, and that version would never be published.
func TestImageChecksMatchDeploy(t *testing.T) {
	const name = "big-apple-connect-box"
	shipped := map[string]bool{}
	files, err := filepath.Glob("deploy/*")
	must(t, err)
	for _, f := range files {
		for line := range strings.SplitSeq(string(bytesAt(t, f)), "\n") {
			shipped[line] = true
		}
	}
	build := string(bytesAt(t, "../../image/build.sh"))
	checks := regexp.MustCompile(`grep -Fxq ("[^"]*"|'[^']*')`).FindAllStringSubmatch(string(bytesAt(t, "../../image/test.sh")), -1)
	if len(checks) == 0 {
		t.Fatal("found no grep -Fxq checks in image/test.sh")
	}
	for _, c := range checks {
		want := strings.ReplaceAll(strings.Trim(c[1], `"'`), "$name", name)
		// build.sh writes its lines with printf, each ended by a literal \n.
		if !shipped[want] && !strings.Contains(build, `\n`+want+`\n`) {
			t.Errorf("image/test.sh expects the line %q, which no file in deploy/ has and image/build.sh doesn't write", want)
		}
	}
}
