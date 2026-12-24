package netd

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
)

// Where the helper lives once installed. Each directory is root-owned (on
// Windows, under Program Files) and holds the helper binary, its pairing
// (config.json), its route journal and the VPN client copies it may start.
const (
	helperName = "hostbay-netd"

	darwinDir   = "/Library/PrivilegedHelperTools/dev.hostbay.netd"
	darwinLabel = "dev.hostbay.netd"
	darwinPlist = "/Library/LaunchDaemons/dev.hostbay.netd.plist"

	linuxDir    = "/var/lib/hostbay-netd"
	linuxSocket = "/run/hostbay-netd/netd.sock" // systemd's RuntimeDirectory, root-owned
	linuxUnit   = "/etc/systemd/system/hostbay-netd.service"

	windowsService = "hostbay-netd"
	windowsPipe    = `\\.\pipe\hostbay-netd`
)

// The admin prompt says what the helper may do (R30).
const (
	installPrompt   = "Hostbay wants to install its network helper. It runs as an administrator and lets only Hostbay add and remove routes through VPN tunnels and the default gateway, set tunnel MTUs, point this Mac's automatic proxy setting at Hostbay while VPNs with sites to route are connected, and start and stop the VPNs you connect system-wide."
	uninstallPrompt = "Hostbay wants to remove its network helper."
)

// vpnClients are copied into the helper's directory at install when they sit
// beside Hostbay, with the libraries they load, so the helper starts only
// copies nobody else can replace. openvpn-aws is OpenVPN patched for AWS
// Client VPN's SSO sign-in; tapctl creates its Windows adapter.
var vpnClients = []string{"openvpn", "openconnect", "openvpn-aws", "tapctl"}

// clientDir is where install puts the VPN clients: on macOS in bin beside
// Frameworks, the layout their @executable_path/../Frameworks install names
// expect (build/darwin/bundle-openconnect.sh); on Windows beside the
// helper, where both the clients and the helper's own Wintun load their
// DLLs from.
func clientDir(dir, goos string) string {
	if goos == "darwin" {
		return filepath.Join(dir, "bin")
	}
	return dir
}

// libDir is where a client's libraries come from beside Hostbay and go in
// dir, and the suffix that marks them; none on Linux, whose clients use the
// system's.
func libDir(dir, appDir, goos string) (src, dst, suffix string) {
	switch goos {
	case "darwin":
		return filepath.Join(appDir, "..", "Frameworks"), filepath.Join(dir, "Frameworks"), ".dylib"
	case "windows":
		return appDir, dir, ".dll"
	}
	return "", "", ""
}

// ClientPath is the installed copy of VPN client name in the helper's
// directory dir.
func ClientPath(dir, name string) string {
	return filepath.Join(clientDir(dir, runtime.GOOS), exeName(name))
}

// ocScriptName is the JScript wrapper install writes beside the Windows
// helper. openconnect on Windows never runs its --script itself: it runs
// cscript.exe "<script>" (/e:JScript for a .js file), so the helper cannot
// be the script directly. The wrapper runs "hostbay-netd.exe oc-script"
// from its own folder, hidden, with the environment openconnect gave
// cscript, and exits with its code. It names no path, so its text is fixed.
const ocScriptName = "oc-script.js"

const ocScript = `// Hostbay: openconnect runs its --script through cscript; run the helper beside this file.
var dir = WScript.ScriptFullName.replace(/[^\\]+$/, "");
var sh = WScript.CreateObject("WScript.Shell");
WScript.Quit(sh.Run('"' + dir + 'hostbay-netd.exe" oc-script', 0, true));
`

// OCScriptPath is the wrapper openconnect runs as its script on Windows.
func OCScriptPath(dir string) string { return filepath.Join(dir, ocScriptName) }

// CheckClient refuses to start VPN client name unless its copy and every
// library beside it belong to owner (root outside tests) and nobody else
// can write them (checkOwned); on Windows, openconnect's script wrapper too.
func CheckClient(dir, name string, owner int) error {
	p := ClientPath(dir, name)
	if err := checkOwned(p, owner); err != nil {
		return err
	}
	if name == "openconnect" && runtime.GOOS == "windows" {
		if err := checkOwned(OCScriptPath(dir), owner); err != nil {
			return err
		}
	}
	_, libs, suffix := libDir(dir, "", runtime.GOOS)
	if libs == "" {
		return nil
	}
	es, err := os.ReadDir(libs)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	for _, e := range es {
		if strings.HasSuffix(strings.ToLower(e.Name()), suffix) {
			if err := checkOwned(filepath.Join(libs, e.Name()), owner); err != nil {
				return err
			}
		}
	}
	return nil
}

func exeName(name string) string {
	if runtime.GOOS == "windows" {
		return name + ".exe"
	}
	return name
}

// run runs an elevation tool and reports its exit code; tests replace it.
var run = func(name string, args ...string) (int, string, error) {
	var stderr bytes.Buffer
	cmd := exec.Command(name, args...)
	cmd.Stderr = &stderr
	err := cmd.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ExitCode(), stderr.String(), nil
	}
	return 0, stderr.String(), err
}

// elevate starts a program elevated through UAC and waits for it (Windows);
// tests replace it.
var elevate = elevateNative

var errElevationCancelled = errors.New("elevation cancelled")

var (
	errCancelled = &Error{CodeCancelled, "The helper was not installed: the administrator prompt was cancelled."}
	errAppImage  = &Error{CodeUnavailable, "System-wide routing cannot run from the AppImage; install Hostbay from the deb or rpm package."}
)

func toolFailed(what string, code int, stderr string, err error) error {
	if err != nil {
		return &Error{CodeFailed, fmt.Sprintf("%s: %v", what, err)}
	}
	return &Error{CodeFailed, fmt.Sprintf("%s failed (exit %d): %s", what, code, strings.TrimSpace(stderr))}
}

// ShellSafePath admits paths that need no escaping inside a single-quoted
// shell word inside an AppleScript string, so the script is the fixed text
// plus the path verbatim.
func ShellSafePath(p string) bool { // p is a macOS path on every OS the tests run on
	return path.IsAbs(p) && !strings.ContainsAny(p, `'"\`) && !strings.ContainsFunc(p, func(r rune) bool { return r < 0x20 || r == 0x7f })
}

// osascriptSafe refuses a path ShellSafePath does not admit.
func osascriptSafe(p string) error {
	if !ShellSafePath(p) {
		return &Error{CodeInvalid, fmt.Sprintf("Hostbay cannot install its helper from %q; move Hostbay to a folder whose path has no quotes or backslashes.", p)}
	}
	return nil
}

func osascript(script string) error {
	code, stderr, err := run("/usr/bin/osascript", "-e", script)
	switch {
	case err == nil && code == 0:
		return nil
	case err == nil && strings.Contains(stderr, "(-128)"): // userCanceledErr
		return errCancelled
	}
	return toolFailed("osascript", code, stderr, err)
}

// installDarwin asks once for an administrator and runs the helper beside
// Hostbay as root with "install", which copies it into darwinDir, records
// the pairing and loads the LaunchDaemon (SetUp).
func installDarwin(helper string, uid int) error {
	if err := osascriptSafe(helper); err != nil {
		return err
	}
	return osascript(fmt.Sprintf(`do shell script "'%s' install %d" with prompt "%s" with administrator privileges`, helper, uid, installPrompt))
}

func uninstallDarwin() error {
	return osascript(fmt.Sprintf(`do shell script "'%s/%s' uninstall" with prompt "%s" with administrator privileges`, darwinDir, helperName, uninstallPrompt))
}

func pkexec(args ...string) error {
	code, stderr, err := run("/usr/bin/pkexec", args...)
	switch {
	case err == nil && code == 0:
		return nil
	case err == nil && code == 126: // the user dismissed the authentication dialog
		return errCancelled
	}
	return toolFailed("pkexec", code, stderr, err)
}

// installLinux runs the helper beside Hostbay as root through polkit; the
// helper reads the installing user from PKEXEC_UID. An AppImage cannot: its
// mount vanishes when Hostbay quits, and the helper ships only in the deb
// and rpm packages.
func installLinux(helper string) error {
	if os.Getenv("APPIMAGE") != "" {
		return errAppImage
	}
	return pkexec(helper, "install")
}

func uninstallLinux() error {
	return pkexec(filepath.Join(linuxDir, helperName), "uninstall")
}

var sidPattern = regexp.MustCompile(`^S-1-[0-9]+(-[0-9]+)+$`)

func elevated(file string, args ...string) error {
	code, err := elevate(file, args...)
	switch {
	case errors.Is(err, errElevationCancelled):
		return errCancelled
	case err == nil && code == 0:
		return nil
	}
	return toolFailed(filepath.Base(file), code, "", err)
}

// installWindows runs the helper beside Hostbay elevated with "install" and
// the installing user's SID; it copies itself under Program Files and
// registers and starts the service (SetUp).
func installWindows(helper, sid string) error {
	if !sidPattern.MatchString(sid) {
		return &Error{CodeInvalid, fmt.Sprintf("%q is not a Windows user SID.", sid)}
	}
	return elevated(helper, "install", sid)
}

func uninstallWindows(installed string) error {
	return elevated(installed, "uninstall")
}

// besideSelf is the path of name in the running executable's directory, where
// packaging puts the helper.
func besideSelf(name string) (string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	if self, err = filepath.EvalSymlinks(self); err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(self), exeName(name)), nil
}

// Status is what Hostbay shows about the helper.
type Status struct {
	// Unavailable says why this build cannot install the helper at all.
	Unavailable string `json:"unavailable,omitempty"`
	Installed   bool   `json:"installed"`
	// Paired is false when the helper belongs to another user or another
	// Hostbay copy: Hostbay offers to re-pair.
	Paired bool `json:"paired"`
	// Running is true when the helper answered.
	Running bool `json:"running"`
	// Current is false when the helper speaks another protocol version:
	// Hostbay offers to reinstall.
	Current bool `json:"current"`
}

// Unavailable says why this build cannot install the helper at all, or "".
func Unavailable() string {
	if runtime.GOOS == "linux" && os.Getenv("APPIMAGE") != "" {
		return errAppImage.Reason
	}
	return ""
}

// GetStatus reads the pairing and tries the helper. Hostbay asks before it
// holds a connection: the helper serves one at a time.
func GetStatus(ctx context.Context) Status {
	if why := Unavailable(); why != "" {
		return Status{Unavailable: why}
	}
	var st Status
	b, err := os.ReadFile(filepath.Join(stateDir(), "config.json"))
	var cfg Config
	if err != nil || json.Unmarshal(b, &cfg) != nil {
		return st
	}
	st.Installed = true
	app, _ := besideSelf("hostbay")
	uid, _ := currentUID()
	st.Paired = authorize(Peer{UID: uid, Exe: app}, cfg) == nil
	c, err := Dial(ctx)
	switch code := errCode(err); {
	case err == nil:
		st.Running, st.Current = true, !stale(c.Build)
		c.Close()
	case code == CodeBusy:
		st.Running, st.Current = true, true
	case code == CodeVersion:
		st.Running = true
	case code == CodeDenied:
		st.Running, st.Current, st.Paired = true, true, false
	}
	return st
}

// stale reports whether the running helper (whose hello said build) is not
// the one shipped beside Hostbay: any change to the helper's code without a
// protocol bump would otherwise leave an old copy "ready". It is false when
// the shipped helper cannot be read, as in a development run.
func stale(build string) bool {
	shipped, err := besideSelf(helperName)
	if err != nil {
		return false
	}
	want, err := fileBuild(shipped)
	return err == nil && want != build
}

// fileBuild is the SHA-256 of the file at path, in hex.
func fileBuild(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// selfBuild is fileBuild of the running executable, "" when unreadable.
var selfBuild = sync.OnceValue(func() string {
	self, err := os.Executable()
	if err != nil {
		return ""
	}
	b, _ := fileBuild(self)
	return b
})

func errCode(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

// setUpDir is the root side of install shared by every platform: it copies
// the running helper and any VPN client beside Hostbay into dir and records
// the pairing. Hostbay is the "hostbay" executable beside the helper.
func setUpDir(dir, uid string) error {
	self, err := os.Executable()
	if err == nil {
		self, err = filepath.EvalSymlinks(self)
	}
	if err != nil {
		return err
	}
	app := filepath.Join(filepath.Dir(self), exeName("hostbay"))
	if _, err := os.Stat(app); err != nil {
		return fmt.Errorf("Hostbay is not beside the helper: %w", err)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		return err
	}
	if err := copyFile(self, filepath.Join(dir, exeName(helperName)), 0o755); err != nil {
		return err
	}
	if err := copyClients(dir, filepath.Dir(app), runtime.GOOS); err != nil {
		return err
	}
	b, err := json.Marshal(Config{UID: uid, App: app})
	if err != nil {
		return err
	}
	return writeFile(filepath.Join(dir, "config.json"), b, 0o644)
}

// copyClients copies each VPN client in appDir, and the libraries beside
// it, into dir; a reinstall replaces the libraries whole.
func copyClients(dir, appDir, goos string) error {
	cdir := clientDir(dir, goos)
	if err := os.MkdirAll(cdir, 0o755); err != nil {
		return err
	}
	if err := os.Chmod(cdir, 0o755); err != nil {
		return err
	}
	for _, name := range vpnClients {
		if goos == "windows" {
			name += ".exe"
		} else if name == "tapctl" {
			continue // Windows only
		}
		src := filepath.Join(appDir, name)
		if fi, err := os.Lstat(src); err == nil {
			if !fi.Mode().IsRegular() {
				return fmt.Errorf("%s is not a regular file", src)
			}
			if err := copyFile(src, filepath.Join(cdir, name), 0o755); err != nil {
				return err
			}
		}
	}
	if goos == "windows" {
		if err := writeFile(OCScriptPath(dir), []byte(ocScript), 0o644); err != nil {
			return err
		}
	}
	src, dst, suffix := libDir(dir, appDir, goos)
	if src == "" {
		return nil
	}
	es, err := os.ReadDir(src)
	if os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	if dst != dir {
		if err := os.RemoveAll(dst); err != nil {
			return err
		}
		if err := os.MkdirAll(dst, 0o755); err != nil {
			return err
		}
	}
	for _, e := range es {
		if e.Type().IsRegular() && strings.HasSuffix(strings.ToLower(e.Name()), suffix) {
			if err := copyFile(filepath.Join(src, e.Name()), filepath.Join(dst, e.Name()), 0o755); err != nil {
				return err
			}
		}
	}
	return nil
}

func copyFile(src, dst string, mode os.FileMode) error {
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return writeFile(dst, b, mode)
}

// writeFile replaces path whole with a file of the given mode.
func writeFile(path string, b []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".install-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(b)
	if err == nil {
		err = tmp.Chmod(mode)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func validUID(s string) error {
	if n, err := strconv.Atoi(s); err != nil || n < 0 || strconv.Itoa(n) != s {
		return fmt.Errorf("%q is not a user id", s)
	}
	return nil
}
