// Command big-apple-connect-box runs one wired speed scan by default.
// Its subcommands collect a ping round, upload observations, or print local
// health or build information.
package main

import (
	"errors"
	"fmt"
	"io"
	"log"
	"os"

	"github.com/m-lab/ndt7-client-go"
	_ "golang.org/x/crypto/x509roots/fallback" // TLS roots when no system pool is available
)

func main() {
	log.SetFlags(0)
	if err := start(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}

// Only run a speed test with no arguments, never on a mistyped command.
func start(args []string) error {
	if len(args) == 0 {
		return measure(".", "scan", system{}, os.Stdout)
	}
	if len(args) == 1 {
		switch args[0] {
		case "version":
			fmt.Println(version)
			return nil
		case "upload":
			return runUpload(".", nil)
		case "ping", "health":
			return measure(".", args[0], system{}, os.Stdout)
		}
	}
	return errors.New("usage: big-apple-connect-box [ping | upload | health | version]")
}

// Gate every local observation before inspecting the host, constructing a
// speed test client or touching SQLite. Only upload can activate the box.
func measure(dir, command string, h host, out io.Writer) error {
	dataDir, err := measurementDir(dir)
	if err != nil || dataDir == "" {
		return err
	}
	switch command {
	case "scan":
		return run(dataDir, mlab{ndt7.NewClient(clientName, version)}, h)
	case "ping":
		return runPings(dataDir, h)
	case "health":
		runHealth(dataDir, h, out)
		return nil
	}
	return errors.New("unknown measurement")
}
