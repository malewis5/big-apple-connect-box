package diag

import (
	"net/netip"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const redacted = "[redacted]"

// modDir marks where module-relative paths start, in source paths and
// -trimpath import paths alike.
const modDir = "apps/box/"

var (
	mac  = regexp.MustCompile(`(?i)\b[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}\b`)
	ipv6 = regexp.MustCompile(`[0-9A-Fa-f]*:[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*(?:%[0-9A-Za-z]+)?`)
	ipv4 = regexp.MustCompile(`\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b`)
	// An absolute path starts a word; "//" in a URL follows a colon, not a space.
	absPath = regexp.MustCompile(`(^|[\s"'(=])/[^\s"'()<>,;:\[\]]+`)
)

// Scrub makes s a single line of at most MaxMessage bytes with addresses
// and paths outside this module replaced by [redacted].
func Scrub(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, strings.ToValidUTF8(s, "?"))
	s = strings.Join(strings.Fields(s), " ")
	s = mac.ReplaceAllString(s, redacted)
	s = ipv6.ReplaceAllStringFunc(s, func(m string) string {
		// Keep punctuation that ends the address, as in "fe80::1: refused".
		addr := strings.TrimRight(m, ":.")
		if _, err := netip.ParseAddr(addr); err != nil {
			return m
		}
		return redacted + m[len(addr):]
	})
	s = ipv4.ReplaceAllString(s, redacted)
	s = absPath.ReplaceAllStringFunc(s, func(m string) string {
		i := strings.IndexByte(m, '/')
		if rel := moduleRel(m[i:]); rel != "" {
			return m[:i] + rel
		}
		return m[:i] + redacted
	})
	return clip(s, MaxMessage)
}

// moduleRel returns path relative to apps/box, or "" outside the module.
func moduleRel(path string) string {
	if i := strings.LastIndex(path, modDir); i >= 0 {
		return path[i+len(modDir):]
	}
	return ""
}

// clip cuts s to at most n bytes without splitting a rune.
func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return strings.TrimRight(s[:n], " ")
}
