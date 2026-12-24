package awsapi

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// iniFile is an AWS config or credentials file as lines, edited in place:
// every line Hostbay does not change (comments, other sections, keys it
// does not know, nested blocks) is written back as it was read.
type iniFile struct {
	lines []string
	eol   string // the file's line break, "\n" or "\r\n"
	final bool   // the file ends with a line break
}

// section names one section of a file: what its header matches, and the
// header a new one gets.
type section struct {
	match  func(inner string) bool
	header string
}

// configSection is a profile's section in the config file, "[profile x]",
// or "[default]" (also matching "[profile default]") for the default one.
func configSection(name string) section {
	header := "profile " + name
	if name == "default" {
		header = "default"
	}
	return section{func(inner string) bool {
		n, ok := strings.CutPrefix(inner, "profile ")
		return (ok && strings.TrimSpace(n) == name) || (name == "default" && inner == "default")
	}, header}
}

// credentialsSection is a profile's section in the credentials file, "[x]".
func credentialsSection(name string) section {
	return section{func(inner string) bool { return inner == name }, name}
}

func parseINIFile(b []byte) *iniFile {
	s := string(b)
	f := &iniFile{eol: "\n", final: true}
	if strings.Contains(s, "\r\n") {
		f.eol = "\r\n"
	}
	if s == "" {
		return f
	}
	f.final = strings.HasSuffix(s, "\n")
	for _, l := range strings.Split(strings.TrimSuffix(s, "\n"), "\n") {
		f.lines = append(f.lines, strings.TrimSuffix(l, "\r"))
	}
	return f
}

// readINIFile reads path; a missing file is an empty one.
func readINIFile(path string) (*iniFile, error) {
	b, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	return parseINIFile(b), nil
}

func (f *iniFile) bytes() []byte {
	out := strings.Join(f.lines, f.eol)
	if f.final && len(f.lines) > 0 {
		out += f.eol
	}
	return []byte(out)
}

// headerOf gives the name in a section header. A comment may follow the
// header, as the AWS CLI allows ("[profile x] # note"); missing it would
// let an edit run on into the next section.
func headerOf(line string) (string, bool) {
	t := strings.TrimSpace(line)
	end := strings.IndexByte(t, ']')
	if !strings.HasPrefix(t, "[") || end < 0 {
		return "", false
	}
	if rest := strings.TrimSpace(t[end+1:]); rest != "" && rest[0] != '#' && rest[0] != ';' {
		return "", false
	}
	return strings.TrimSpace(t[1:end]), true
}

// spans gives each copy of s as [header line, next header line).
func (f *iniFile) spans(s section) [][2]int {
	var out [][2]int
	for i := 0; i < len(f.lines); i++ {
		inner, ok := headerOf(f.lines[i])
		if !ok || !s.match(inner) {
			continue
		}
		end := i + 1
		for end < len(f.lines) {
			if _, ok := headerOf(f.lines[end]); ok {
				break
			}
			end++
		}
		out = append(out, [2]int{i, end})
		i = end - 1
	}
	return out
}

// lastSetting is the last line of a span that is a setting or part of a
// nested block. Comments and blank lines after it usually introduce the
// next section, so new keys go before them.
func (f *iniFile) lastSetting(sp [2]int) int {
	last := sp[0]
	for i := sp[0] + 1; i < sp[1]; i++ {
		t := strings.TrimSpace(f.lines[i])
		if t != "" && t[0] != '#' && t[0] != ';' {
			last = i
		}
	}
	return last
}

// isKey reports a top-level "key = value" line; indented lines belong to
// a nested block such as "s3 =".
func isKey(line, key string) bool {
	if line == "" || line[0] == ' ' || line[0] == '\t' {
		return false
	}
	k, _, ok := strings.Cut(line, "=")
	return ok && strings.TrimSpace(k) == key
}

// set gives key the value in every copy of s, adding it after the first
// copy's last setting, or a new section at the end, when it is missing.
func (f *iniFile) set(s section, key, value string) {
	line := key + " = " + value
	sps := f.spans(s)
	if len(sps) == 0 {
		if n := len(f.lines); n > 0 && strings.TrimSpace(f.lines[n-1]) != "" {
			f.lines = append(f.lines, "")
		}
		f.lines = append(f.lines, "["+s.header+"]", line)
		return
	}
	found := false
	for _, sp := range sps {
		for i := sp[0] + 1; i < sp[1]; i++ {
			if isKey(f.lines[i], key) {
				f.lines[i], found = line, true
			}
		}
	}
	if !found {
		at := f.lastSetting(sps[0]) + 1
		f.lines = append(f.lines[:at], append([]string{line}, f.lines[at:]...)...)
	}
}

// del removes key from every copy of s.
func (f *iniFile) del(s section, key string) {
	sps := f.spans(s)
	for j := len(sps) - 1; j >= 0; j-- {
		for i := sps[j][1] - 1; i > sps[j][0]; i-- {
			if isKey(f.lines[i], key) {
				f.lines = append(f.lines[:i], f.lines[i+1:]...)
			}
		}
	}
}

// removeSections removes every copy of s, from its header to its last
// setting, and reports whether there was one.
func (f *iniFile) removeSections(s section) bool {
	sps := f.spans(s)
	for j := len(sps) - 1; j >= 0; j-- {
		start, end := sps[j][0], f.lastSetting(sps[j])+1
		f.lines = append(f.lines[:start], f.lines[end:]...)
		if start > 0 && start < len(f.lines) && strings.TrimSpace(f.lines[start-1]) == "" && strings.TrimSpace(f.lines[start]) == "" {
			f.lines = append(f.lines[:start], f.lines[start+1:]...)
		}
	}
	return len(sps) > 0
}

// writeAWSFile replaces an AWS file with data. A symlink is followed, so
// the link stays and its target changes. The old file is copied to
// <file>.hostbay.bak first, and the new one is written to a temporary file
// in the same folder and renamed over it, so a failed write leaves the old
// file whole. The credentials file is always mode 0600; the config file
// keeps its mode, or gets 0600 when new.
func writeAWSFile(path string, data []byte, credentials bool) error {
	real := path
	if p, err := filepath.EvalSymlinks(path); err == nil {
		real = p
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	dir := filepath.Dir(real)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	mode := fs.FileMode(0o600)
	if old, err := os.ReadFile(real); err == nil {
		if fi, err := os.Stat(real); err == nil && !credentials {
			mode = fi.Mode().Perm()
		}
		bak := real + ".hostbay.bak"
		btmp, err := os.CreateTemp(dir, ".hostbay-aws-bak-*")
		if err != nil {
			return err
		}
		if err := btmp.Chmod(0o600); err != nil {
			btmp.Close()
			os.Remove(btmp.Name())
			return err
		}
		if _, err := btmp.Write(old); err != nil {
			btmp.Close()
			os.Remove(btmp.Name())
			return err
		}
		if err := btmp.Close(); err != nil {
			os.Remove(btmp.Name())
			return err
		}
		if err := os.Rename(btmp.Name(), bak); err != nil {
			os.Remove(btmp.Name())
			return err
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".hostbay-aws-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // a no-op once renamed
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), real)
}
