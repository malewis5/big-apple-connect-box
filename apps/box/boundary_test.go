package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// TestSelfContainedBoundary enforces the box's OS and dependency boundary on
// all non-test Go files in this module, subpackages included. Adding a new
// external dependency, starting a process, or reading a new OS path requires
// an intentional allowlist update here.
//
// Unused allowlist entries also fail the test so the boundary stays tight.
func TestSelfContainedBoundary(t *testing.T) {
	// Direct third-party imports allowed in non-test Go files.
	allowedExternalImports := map[string]bool{
		"github.com/m-lab/ndt7-client-go":                        true,
		"github.com/m-lab/ndt7-client-go/spec":                   true,
		"github.com/sigstore/sigstore-go/pkg/bundle":             true,
		"github.com/sigstore/sigstore-go/pkg/fulcio/certificate": true,
		"github.com/sigstore/sigstore-go/pkg/root":               true,
		"github.com/sigstore/sigstore-go/pkg/tuf":                true,
		"github.com/sigstore/sigstore-go/pkg/verify":             true,
		"golang.org/x/crypto/x509roots/fallback":                 true,
		"golang.org/x/sys/unix":                                  true, // lock measuring writes across the two oneshot services
		"golang.org/x/mod/semver":                                true,
		"golang.org/x/net/icmp":                                  true,
		"golang.org/x/net/ipv4":                                  true,
		"modernc.org/sqlite":                                     true,
	}

	// OS filesystem paths the program is allowed to reference directly.
	allowedOSPaths := map[string]bool{
		"/etc/resolv.conf":                   true,
		"/proc/net/route":                    true,
		"/proc/sys/kernel/random/boot_id":    true,
		"/proc/uptime":                       true,
		"/run/systemd/timesync/synchronized": true,
		"/sys/class/net/":                    true,
	}

	// Files allowed to import os/exec, each with the reason. An entry names
	// one file, not a package, so a new file that starts processes needs
	// its own. syscall and os.StartProcess stay banned everywhere.
	allowedExecFiles := map[string]string{
		"update/selftest.go": "runs a new release's self-test",
	}

	osPrefixes := []string{
		"/bin/", "/dev/", "/etc/", "/proc/", "/run/", "/sys/", "/usr/", "/var/",
	}

	var matches []string
	err := filepath.WalkDir(".", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			base := d.Name()
			if path != "." && (strings.HasPrefix(base, ".") || base == "testdata" || base == "node_modules" || base == "dist") {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasSuffix(path, ".go") && !strings.HasSuffix(path, "_test.go") {
			matches = append(matches, filepath.ToSlash(path))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	usedExternal := map[string]bool{}
	usedOSPaths := map[string]bool{}
	usedExec := map[string]bool{}

	fset := token.NewFileSet()
	for _, name := range matches {
		file, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}

		osAliases := map[string]bool{}
		for _, imp := range file.Imports {
			pkg, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				t.Fatalf("%s: unquote import %s: %v", name, imp.Path.Value, err)
			}
			if imp.Name != nil && imp.Name.Name == "." {
				t.Errorf("%s: dot-import of %q is not allowed", name, pkg)
			}
			switch {
			case pkg == "C":
				t.Errorf("%s: cgo import %q is not allowed (keep the box a pure-Go static binary)", name, pkg)
			case pkg == "os/exec" && allowedExecFiles[name] != "":
				usedExec[name] = true
			case pkg == "os/exec" || pkg == "syscall":
				t.Errorf("%s: import %q is not allowed (keep the box self-contained)", name, pkg)
			case pkg == modulePath || strings.HasPrefix(pkg, modulePath+"/"):
				// This module's own packages are checked as files above.
			case pkg == "os":
				alias := "os"
				if imp.Name != nil {
					alias = imp.Name.Name
				}
				if alias != "_" && alias != "." {
					osAliases[alias] = true
				}
			case isExternalImport(pkg):
				if !allowedExternalImports[pkg] {
					t.Errorf("%s: external import %q is not in allowedExternalImports", name, pkg)
				} else {
					usedExternal[pkg] = true
				}
			}
		}

		ast.Inspect(file, func(n ast.Node) bool {
			switch node := n.(type) {
			case *ast.SelectorExpr:
				if id, ok := node.X.(*ast.Ident); ok {
					if osAliases[id.Name] && node.Sel.Name == "StartProcess" {
						t.Errorf("%s:%d: %s.StartProcess is not allowed", name, fset.Position(node.Pos()).Line, id.Name)
					}
				}
			case *ast.BasicLit:
				if node.Kind != token.STRING {
					return true
				}
				val, err := strconv.Unquote(node.Value)
				if err != nil {
					return true
				}
				for _, prefix := range osPrefixes {
					if strings.HasPrefix(val, prefix) {
						if !allowedOSPaths[val] {
							t.Errorf("%s:%d: OS path %q is not in allowedOSPaths", name, fset.Position(node.Pos()).Line, val)
						} else {
							usedOSPaths[val] = true
						}
						break
					}
				}
			}
			return true
		})
	}

	for pkg := range allowedExternalImports {
		if !usedExternal[pkg] {
			t.Errorf("allowedExternalImports entry %q is unused; remove it", pkg)
		}
	}
	for p := range allowedOSPaths {
		if !usedOSPaths[p] {
			t.Errorf("allowedOSPaths entry %q is unused; remove it", p)
		}
	}
	for f := range allowedExecFiles {
		if !usedExec[f] {
			t.Errorf("allowedExecFiles entry %q is unused; remove it", f)
		}
	}
}

// modulePath is this module's import path, from go.mod.
const modulePath = "github.com/malewis5/big-apple-connect-box/apps/box"

// isExternalImport reports whether pkg is a third-party module path rather than
// a Go standard library package (first path segment contains a dot).
func isExternalImport(pkg string) bool {
	first, _, _ := strings.Cut(pkg, "/")
	return strings.Contains(first, ".")
}
