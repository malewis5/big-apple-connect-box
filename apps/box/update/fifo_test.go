package update

import "os/exec"

// mkfifo makes a named pipe at path, for the tests of files that must be
// plain ones.
func mkfifo(path string) error { return exec.Command("mkfifo", path).Run() }
