// Command big-apple-connect-box runs one wired speed scan by default.
// The coordinate command runs managed scheduling. Other subcommands collect
// one ping round, upload observations, or print health or build information.
package main

import (
	"errors"
	"fmt"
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
	switch {
	case len(args) == 0:
		return run(".", mlab{ndt7.NewClient(clientName, version)}, system{})
	case len(args) == 1 && args[0] == "version":
		fmt.Println(version)
		return nil
	case len(args) == 1 && args[0] == "ping":
		return runPings(".", system{})
	case len(args) == 1 && args[0] == "upload":
		return runUpload(".", nil)
	case len(args) == 1 && args[0] == "coordinate":
		return coordinate(".", nil, system{}, func() error {
			return run(".", mlab{ndt7.NewClient(clientName, version)}, system{})
		})
	case len(args) == 1 && args[0] == "inventory":
		return runInventory(".", nil, system{}, os.Stdout)
	case len(args) == 1 && args[0] == "health":
		runHealth(".", system{}, os.Stdout)
		return nil
	}
	return errors.New("usage: big-apple-connect-box [ping | upload | coordinate | health | inventory | version]")
}
