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
	ipv6 = regexp.MustCompile(`[0-9A-Fa-f.]*:[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*(?:%[0-9A-Za-z-]+)?`)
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
	// IPv6 goes first, so a MAC-shaped tail can't leave its prefix behind.
	s = scrubIPv6(s)
	s = mac.ReplaceAllString(s, redacted)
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

// scrubIPv6 redacts the IPv6 addresses in each run of hex digits, colons and
// dots that ipv6 finds in s, the leftmost longest first, so a port, label or
// dots around one stay: "addr:[redacted]:443".
func scrubIPv6(s string) string {
	var b strings.Builder
	last := 0
	for _, run := range ipv6.FindAllStringIndex(s, -1) {
		for i := run[0]; i < run[1]; i++ {
			if j := addrEnd(s, i, run[1]); j > 0 {
				b.WriteString(s[last:i])
				b.WriteString(redacted)
				last, i = j, j-1
			}
		}
	}
	b.WriteString(s[last:])
	return b.String()
}

// addrEnd returns where an IPv6 address that starts at i, in a run that ends
// at end, stops being redacted, or 0 when none starts there. Only an address
// with three groups or more may touch a word ("addr2001:db8::1ms"), so
// "std::vector" and "failed::" stay. One with "::" takes the rest of the run
// but one ending mark ("fe80::1: refused"), as only IPv6 writes "::", even an
// overlong "2001:db8::aa:bb:cc:dd:ee:ff".
func addrEnd(s string, i, end int) int {
	glued := i > 0 && word(s[i-1])
	for j := min(end, i+maxAddr); j > i+1; j-- {
		a, err := netip.ParseAddr(s[i:j])
		if err != nil || !a.Is6() || (glued || j < len(s) && word(s[j])) && !plain(s[i:j]) {
			continue
		}
		if !strings.Contains(s[i:j], "::") {
			return j
		}
		if end > j && (s[end-1] == ':' || s[end-1] == '.') {
			end--
		}
		return end
	}
	return 0
}

// maxAddr is the longest IPv6 address with a zone, as text.
const maxAddr = 64

// plain reports whether the address a has three groups or more, not counting
// its zone, so it is plainly an address and not a word's "d::".
func plain(a string) bool {
	a, _, _ = strings.Cut(a, "%")
	return len(strings.FieldsFunc(a, func(r rune) bool { return r == ':' || r == '.' })) >= 3
}

func word(c byte) bool {
	return c == '_' || '0' <= c && c <= '9' || 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z'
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
