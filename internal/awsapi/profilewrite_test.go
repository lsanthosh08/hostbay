package awsapi

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func readFile(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestINIEditKeepsWhatItDoesNotTouch(t *testing.T) {
	in := "# top comment\n[profile a]\nregion = us-east-1\n; why\ncustom_key = keep me\ns3 =\n  max_concurrent_requests = 4\n\n# comment for b\n[profile b]\nregion = eu-west-1\n[services x]\nfoo = bar\n"
	f := parseINIFile([]byte(in))
	if got := string(f.bytes()); got != in {
		t.Fatalf("round trip changed the file:\n%q", got)
	}
	a := configSection("a")
	f.set(a, "region", "ap-southeast-1")
	f.set(a, "sso_role_name", "Reader")
	f.set(configSection("new"), "region", "us-west-2")
	want := "# top comment\n[profile a]\nregion = ap-southeast-1\n; why\ncustom_key = keep me\ns3 =\n  max_concurrent_requests = 4\nsso_role_name = Reader\n\n# comment for b\n[profile b]\nregion = eu-west-1\n[services x]\nfoo = bar\n\n[profile new]\nregion = us-west-2\n"
	if got := string(f.bytes()); got != want {
		t.Fatalf("set:\n%s\nwant:\n%s", got, want)
	}
	f.del(a, "custom_key")
	if strings.Contains(string(f.bytes()), "custom_key") {
		t.Fatal("del left the key")
	}
}

func TestINIRemoveSectionTakesEveryCopyOnly(t *testing.T) {
	in := "[default]\nregion = us-east-1\n\n[profile x]\nregion = a\n\n# about y\n[profile y]\nregion = b\n[profile x]\noutput = json\n"
	f := parseINIFile([]byte(in))
	if !f.removeSections(configSection("x")) {
		t.Fatal("nothing removed")
	}
	want := "[default]\nregion = us-east-1\n\n# about y\n[profile y]\nregion = b\n"
	if got := string(f.bytes()); got != want {
		t.Fatalf("got:\n%q\nwant:\n%q", got, want)
	}
	// [profile default] and [default] are both the default profile.
	f = parseINIFile([]byte("[profile default]\nregion = a\n[default]\nregion = b\n"))
	f.removeSections(configSection("default"))
	if got := string(f.bytes()); strings.TrimSpace(got) != "" {
		t.Fatalf("default not removed: %q", got)
	}
}

// A header with a comment after it still starts a section, so editing or
// removing the section before it stops there.
func TestINIHeaderWithComment(t *testing.T) {
	in := "[profile a]\nregion = us-east-1\n[profile b] # note\nregion = eu-west-1\n"
	f := parseINIFile([]byte(in))
	f.removeSections(configSection("a"))
	if got := string(f.bytes()); got != "[profile b] # note\nregion = eu-west-1\n" {
		t.Fatalf("got %q", got)
	}
	f.set(configSection("b"), "output", "json")
	if got := string(f.bytes()); got != "[profile b] # note\nregion = eu-west-1\noutput = json\n" {
		t.Fatalf("got %q", got)
	}
	isolate(t, in, "")
	if ps, err := Profiles(); err != nil || len(ps) != 2 || ps[1].Name != "b" || ps[1].Region != "eu-west-1" {
		t.Fatalf("profiles %+v %v", ps, err)
	}
}

func TestINIKeepsCRLFAndMissingFinalNewline(t *testing.T) {
	f := parseINIFile([]byte("[x]\r\na = 1"))
	f.set(credentialsSection("x"), "b", "2")
	if got := string(f.bytes()); got != "[x]\r\na = 1\r\nb = 2" {
		t.Fatalf("got %q", got)
	}
}

func TestSaveProfileSSOAndKeys(t *testing.T) {
	isolate(t, "# mine\n[profile other]\nrole_arn = arn:aws:iam::123456789012:role/x\nsource_profile = base\n", "")
	cfg, cred := os.Getenv("AWS_CONFIG_FILE"), os.Getenv("AWS_SHARED_CREDENTIALS_FILE")

	sso := ProfileForm{Name: "dev", Kind: "sso", Region: "us-east-1", SSOStartURL: "https://sso.example.test/start", SSORegion: "us-east-1", SSOAccountID: "123456789012", SSORoleName: "Reader"}
	if err := SaveProfile(sso, true); err != nil {
		t.Fatal(err)
	}
	if err := SaveProfile(sso, true); err == nil {
		t.Fatal("created a profile that already exists")
	}
	got := readFile(t, cfg)
	for _, s := range []string{"# mine", "role_arn = arn:aws:iam::123456789012:role/x", "[profile dev]", "sso_start_url = https://sso.example.test/start", "sso_account_id = 123456789012", "sso_role_name = Reader"} {
		if !strings.Contains(got, s) {
			t.Fatalf("config lacks %q:\n%s", s, got)
		}
	}
	if _, err := os.Stat(cfg + ".hostbay.bak"); err != nil {
		t.Fatal("no backup of the config file:", err)
	}

	// Switching to keys moves the profile to the credentials file and
	// drops its SSO settings.
	keys := ProfileForm{Name: "dev", Kind: "keys", Region: "eu-west-1", AccessKeyID: "AKIAEXAMPLEKEY000001"}
	if err := SaveProfile(keys, false); err == nil {
		t.Fatal("saved an access-key profile without a secret key")
	}
	keys.SecretAccessKey = "sample/secret+key"
	if err := SaveProfile(keys, false); err != nil {
		t.Fatal(err)
	}
	if got := readFile(t, cfg); strings.Contains(got, "sso_") || !strings.Contains(got, "region = eu-west-1") {
		t.Fatalf("config after switch:\n%s", got)
	}
	if got := readFile(t, cred); !strings.Contains(got, "[dev]\naws_access_key_id = AKIAEXAMPLEKEY000001\naws_secret_access_key = sample/secret+key") {
		t.Fatalf("credentials:\n%s", got)
	}
	if runtime.GOOS != "windows" {
		if fi, _ := os.Stat(cred); fi.Mode().Perm() != 0o600 {
			t.Fatalf("credentials mode %v", fi.Mode().Perm())
		}
	}

	// Read never returns the secret; a blank secret on save keeps it.
	f, err := ReadProfile("dev")
	if err != nil || f.Kind != "keys" || !f.HasSecret || f.SecretAccessKey != "" || f.AccessKeyID != "AKIAEXAMPLEKEY000001" {
		t.Fatalf("read: %+v %v", f, err)
	}
	f.Region = "us-west-2"
	if err := SaveProfile(f, false); err != nil {
		t.Fatal(err)
	}
	if got := readFile(t, cred); !strings.Contains(got, "aws_secret_access_key = sample/secret+key") {
		t.Fatalf("blank secret dropped the stored one:\n%s", got)
	}

	// An assume-role profile is other: region only.
	if f, _ := ReadProfile("other"); f.Kind != "other" {
		t.Fatalf("kind %q", f.Kind)
	}
	if err := SaveProfile(ProfileForm{Name: "other", Kind: "sso", SSOStartURL: "https://sso.example.test/start", SSORegion: "us-east-1", SSOAccountID: "123456789012", SSORoleName: "R"}, false); err == nil {
		t.Fatal("rewrote an assume-role profile as SSO")
	}
	if err := SaveProfile(ProfileForm{Name: "other", Kind: "other", Region: "ap-south-1"}, false); err != nil {
		t.Fatal(err)
	}

	if err := DeleteProfile("dev"); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(readFile(t, cfg), "dev") || strings.Contains(readFile(t, cred), "dev") {
		t.Fatal("delete left the profile")
	}
	if !strings.Contains(readFile(t, cred+".hostbay.bak"), "[dev]") {
		t.Fatal("no backup of the credentials file before delete")
	}
}

// A key pair kept in the config file (which AWS allows) moves whole to the
// credentials file on any save, so the SDK never sees half a pair; a new
// key ID needs its own secret.
func TestSaveProfileKeepsKeyPairTogether(t *testing.T) {
	isolate(t, "[profile k]\nregion = us-east-1\naws_access_key_id = AKIAEXAMPLEKEY000001\naws_secret_access_key = sample/secret+key\naws_session_token = sample-token\n", "")
	cfg, cred := os.Getenv("AWS_CONFIG_FILE"), os.Getenv("AWS_SHARED_CREDENTIALS_FILE")
	f, err := ReadProfile("k")
	if err != nil {
		t.Fatal(err)
	}
	f.AccessKeyID = "AKIAEXAMPLEKEY000002"
	if err := SaveProfile(f, false); err == nil {
		t.Fatal("saved a new key ID with the old secret")
	}
	f.AccessKeyID, f.Region = "AKIAEXAMPLEKEY000001", "us-west-2"
	if err := SaveProfile(f, false); err != nil {
		t.Fatal(err)
	}
	if got := readFile(t, cfg); strings.Contains(got, "aws_") || !strings.Contains(got, "region = us-west-2") {
		t.Fatalf("config:\n%s", got)
	}
	want := "[k]\naws_access_key_id = AKIAEXAMPLEKEY000001\naws_secret_access_key = sample/secret+key\naws_session_token = sample-token\n"
	if got := readFile(t, cred); got != want {
		t.Fatalf("credentials:\n%q\nwant:\n%q", got, want)
	}
}

func TestSaveProfileRefusesInjection(t *testing.T) {
	isolate(t, "", "")
	for _, f := range []ProfileForm{
		{Name: "bad]name", Kind: "keys", AccessKeyID: "AKIAEXAMPLEKEY000001", SecretAccessKey: "s"},
		{Name: "-flag", Kind: "keys", AccessKeyID: "AKIAEXAMPLEKEY000001", SecretAccessKey: "s"},
		{Name: "ok", Kind: "keys", AccessKeyID: "AKIAEXAMPLEKEY000001", SecretAccessKey: "s\n[evil]"},
		{Name: "ok", Kind: "sso", SSOStartURL: "https://sso.example.test/\nx = y", SSORegion: "us-east-1", SSOAccountID: "123456789012", SSORoleName: "R"},
		{Name: "ok", Kind: "sso", SSOStartURL: "http://sso.example.test/", SSORegion: "us-east-1", SSOAccountID: "123456789012", SSORoleName: "R"},
		{Name: "ok", Kind: "sso", SSOStartURL: "https://sso.example.test/", SSORegion: "us-east-1", SSOAccountID: "1234", SSORoleName: "R"},
		{Name: "ok", Kind: "keys", Region: "nowhere", AccessKeyID: "AKIAEXAMPLEKEY000001", SecretAccessKey: "s"},
	} {
		if err := SaveProfile(f, true); err == nil {
			t.Errorf("saved %+v", f)
		}
	}
}

func TestSaveProfileSharedSSOSessionIsReadOnly(t *testing.T) {
	isolate(t, sampleConfig, "")
	f, err := ReadProfile("sso-base")
	if err != nil || f.Kind != "sso" || f.SSOSession != "corp" || f.SSOStartURL != "https://sample.example.test/start" {
		t.Fatalf("read: %+v %v", f, err)
	}
	f.SSOStartURL, f.SSORoleName = "https://changed.example.test/start", "Admin"
	if err := SaveProfile(f, false); err != nil {
		t.Fatal(err)
	}
	got := readFile(t, os.Getenv("AWS_CONFIG_FILE"))
	if !strings.Contains(got, "sso_start_url = https://sample.example.test/start") || strings.Contains(got, "changed.example") || !strings.Contains(got, "sso_role_name = Admin") {
		t.Fatalf("config:\n%s", got)
	}
}

func TestWriteAWSFileKeepsSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlinks need privileges on Windows")
	}
	dir := t.TempDir()
	target := filepath.Join(dir, "dotfiles-config")
	os.WriteFile(target, []byte("[default]\n"), 0o644)
	link := filepath.Join(dir, "config")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if err := writeAWSFile(link, []byte("[default]\nregion = us-east-1\n"), false); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Lstat(link); fi.Mode()&os.ModeSymlink == 0 {
		t.Fatal("the link was replaced by a file")
	}
	if got := readFile(t, target); !strings.Contains(got, "region") {
		t.Fatalf("target: %q", got)
	}
	if fi, _ := os.Stat(target); fi.Mode().Perm() != 0o644 {
		t.Fatalf("config mode changed to %v", fi.Mode().Perm())
	}
}

func TestProfileKinds(t *testing.T) {
	isolate(t, sampleConfig, sampleCredentials)
	ps, err := Profiles()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"sso-base": "sso", "keys-only": "keys", "zeta": "other", "default": "other", "mfa-role": "other"}
	for _, p := range ps {
		if k, ok := want[p.Name]; ok && p.Kind != k {
			t.Errorf("%s: kind %q, want %q", p.Name, p.Kind, k)
		}
	}
}

// An existing credentials file looser than 0600 is tightened on write, and
// every backup (which holds the old keys) is 0600; the config file keeps
// its own mode.
func TestWriteAWSFileModes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no Unix modes")
	}
	dir := t.TempDir()
	cred, cfg := filepath.Join(dir, "credentials"), filepath.Join(dir, "config")
	for _, p := range []string{cred, cfg} {
		if err := os.WriteFile(p, []byte("[x]\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(p, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := writeAWSFile(cred, []byte("[y]\n"), true); err != nil {
		t.Fatal(err)
	}
	if err := writeAWSFile(cfg, []byte("[y]\n"), false); err != nil {
		t.Fatal(err)
	}
	for p, want := range map[string]os.FileMode{cred: 0o600, cred + ".hostbay.bak": 0o600, cfg: 0o644, cfg + ".hostbay.bak": 0o600} {
		fi, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode().Perm() != want {
			t.Errorf("%s: mode %v, want %v", filepath.Base(p), fi.Mode().Perm(), want)
		}
	}
}
