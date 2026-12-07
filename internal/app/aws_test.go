package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"hostbay/internal/apperr"
	"hostbay/internal/awsapi"
)

// awsFiles points the AWS config files and home folder at a temp dir, so
// no test reads this computer's own AWS setup.
func awsFiles(t *testing.T, config string) {
	t.Helper()
	dir := t.TempDir()
	cfg := filepath.Join(dir, "config")
	if err := os.WriteFile(cfg, []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AWS_CONFIG_FILE", cfg)
	t.Setenv("AWS_SHARED_CREDENTIALS_FILE", filepath.Join(dir, "credentials"))
	t.Setenv("HOME", dir)
	t.Setenv("USERPROFILE", dir)
	t.Setenv("AWS_EC2_METADATA_DISABLED", "true")
	for _, k := range []string{"AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"} {
		t.Setenv(k, "")
		os.Unsetenv(k)
	}
}

const awsTestConfig = `
[profile sso-base]
sso_session = corp
sso_account_id = 123456789012
sso_role_name = Sample
region = us-east-1

[sso-session corp]
sso_start_url = https://sample.example.test/start
sso_region = us-east-1

[profile role]
source_profile = sso-base
role_arn = arn:aws:iam::123456789012:role/sample
region = us-east-1

[profile mfa]
role_arn = arn:aws:iam::123456789012:role/admin
mfa_serial = arn:aws:iam::123456789012:mfa/sample
credential_source = Environment

[profile proc]
region = us-east-1
credential_process = printf '{"Version": "one", "AccessKeyId": "AKIDSAMPLE", "SecretAccessKey": "sample-secret-key"}'

[profile --debug]
region = us-east-1
`

func TestAwsRefusesBadInputs(t *testing.T) {
	awsFiles(t, awsTestConfig)
	s := &AwsService{}
	ctx := context.Background()
	if _, err := s.AwsInstances(ctx, "missing", "us-east-1"); err == nil || !strings.Contains(err.Error(), "missing") {
		t.Errorf("a profile not in the config files: %v", err)
	}
	const id = "i-0123456789abcdef0"
	if _, err := s.AwsInstances(ctx, "sso-base", "us-east-1;x"); err == nil || !strings.Contains(err.Error(), "not an AWS region") {
		t.Errorf("a malformed region must be refused: %v", err)
	}
	if err := s.AwsInstanceAction(ctx, "sso-base", "us-east-1", id, "terminate"); err == nil || !strings.Contains(err.Error(), "unknown instance action") {
		t.Errorf("terminate must be refused: %v", err)
	}
	if err := s.AwsInstanceAction(ctx, "sso-base", "us-east-1", "-i-1", "stop"); err == nil || !strings.Contains(err.Error(), "not an EC2 instance ID") {
		t.Errorf("a malformed instance ID must be refused: %v", err)
	}
	if _, err := s.AwsShell(ctx, "owner", "sso-base", "us-east-1;x", id, 80, 24); err == nil || !strings.Contains(err.Error(), "not an AWS region") {
		t.Errorf("a shell in a malformed region must be refused: %v", err)
	}
	if _, err := s.AwsShell(ctx, "owner", "sso-base", "us-east-1", "-i-1", 80, 24); err == nil || !strings.Contains(err.Error(), "not an EC2 instance ID") {
		t.Errorf("a shell on a malformed instance ID must be refused: %v", err)
	}
	if _, err := s.AwsShell(ctx, "owner", "--debug", "us-east-1", "i-0123456789abcdef0", 80, 24); err == nil || !strings.Contains(err.Error(), "--debug") {
		t.Errorf("a profile named like a flag must be refused: %v", err)
	}
	if _, err := s.AwsSignIn(ctx, "owner", "--debug", 80, 24); err == nil {
		t.Error("a profile named like a flag must be refused for sign-in")
	}
}

func TestAwsSignInNeeded(t *testing.T) {
	awsFiles(t, awsTestConfig)
	s := &AwsService{}
	for _, profile := range []string{"sso-base", "role"} {
		_, err := s.AwsAccount(context.Background(), profile, "us-east-1")
		var ae *apperr.Error
		if !errors.As(err, &ae) || ae.Code != apperr.AWSSignIn || ae.Details["profile"] != "sso-base" {
			t.Errorf("%s: want AWSSignIn naming sso-base, got %v", profile, err)
		}
	}
}

func TestAwsMFAProfileRefused(t *testing.T) {
	awsFiles(t, awsTestConfig)
	_, err := (&AwsService{}).AwsAccount(context.Background(), "mfa", "us-east-1")
	if err == nil || !strings.Contains(err.Error(), "MFA") {
		t.Fatalf("want the MFA message, got %v", err)
	}
}

func TestAwsCredentialProcessOutputNotShown(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the sample credential_process is a POSIX shell command")
	}
	awsFiles(t, awsTestConfig)
	_, err := (&AwsService{}).AwsAccount(context.Background(), "proc", "us-east-1")
	if err == nil {
		t.Fatal("malformed credential_process output must fail")
	}
	if strings.Contains(err.Error(), "sample-secret-key") || strings.Contains(err.Error(), "AKIDSAMPLE") {
		t.Fatalf("the error repeats the process output: %v", err)
	}
	if !strings.Contains(err.Error(), "proc") {
		t.Errorf("the error should name the profile: %v", err)
	}
}

func TestAwsSignInUsesSSORoot(t *testing.T) {
	awsFiles(t, awsTestConfig)
	p, err := awsProfile("role")
	if err != nil {
		t.Fatal(err)
	}
	args, err := signInArgs(p)
	if err != nil || strings.Join(args, " ") != "sso login --profile sso-base" {
		t.Fatalf("args = %v %v", args, err)
	}
	p, _ = awsProfile("proc")
	if _, err := signInArgs(p); err == nil {
		t.Error("a profile without SSO has nothing to sign in to")
	}
}

func TestAwsMissingCLI(t *testing.T) {
	t.Setenv("PATH", "")
	if _, err := awsapi.FindCLI(); err == nil {
		t.Skip("the AWS CLI is in an install folder on this computer")
	}
	awsFiles(t, awsTestConfig)
	_, err := (&AwsService{}).AwsSignIn(context.Background(), "owner", "sso-base", 80, 24)
	if err == nil || !strings.Contains(err.Error(), "AWS CLI") {
		t.Fatalf("want an error naming the AWS CLI, got %v", err)
	}
}

func TestCopiedSecretIsClearedOnlyIfStillThere(t *testing.T) {
	var mu sync.Mutex
	clip, sets := "", 0
	old := awsClipboard
	awsClipboard.set = func(s string) bool { mu.Lock(); clip = s; sets++; mu.Unlock(); return true }
	awsClipboard.get = func() (string, bool) { mu.Lock(); defer mu.Unlock(); return clip, true }
	t.Cleanup(func() { awsClipboard = old })
	read := func() string { s, _ := awsClipboard.get(); return s }
	waitFor := func(want string) {
		t.Helper()
		for end := time.Now().Add(2 * time.Second); read() != want; time.Sleep(5 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatalf("clipboard %q, want %q", read(), want)
			}
		}
	}

	copyThenClear("s3cr3t", 20*time.Millisecond)
	if read() != "s3cr3t" {
		t.Fatal("not copied")
	}
	waitFor("")

	copyThenClear("s3cr3t", 20*time.Millisecond)
	awsClipboard.set("something the user copied")
	time.Sleep(100 * time.Millisecond)
	if read() != "something the user copied" {
		t.Fatal("cleared something else the user copied")
	}

	// A second copy restarts the wait: the first copy's timer leaves it.
	copyThenClear("s3cr3t", 300*time.Millisecond)
	time.Sleep(150 * time.Millisecond)
	copyThenClear("s3cr3t", 300*time.Millisecond)
	time.Sleep(225 * time.Millisecond)
	if read() != "s3cr3t" {
		t.Fatal("the first copy's timer cleared the second copy")
	}
	waitFor("")

	// Quitting clears a secret still waiting to be cleared, and only that.
	copyThenClear("s3cr3t", time.Hour)
	if err := (&AwsService{}).ServiceShutdown(); err != nil || read() != "" {
		t.Fatalf("shutdown left %q (%v)", read(), err)
	}
	awsClipboard.set("later")
	(&AwsService{}).ServiceShutdown()
	if read() != "later" {
		t.Fatal("shutdown cleared something it did not copy")
	}

	// A binary secret never reaches the clipboard.
	mu.Lock()
	before := sets
	mu.Unlock()
	if err := copySecretValue(awsapi.SecretValue{Binary: true}); err == nil {
		t.Fatal("copied a binary secret")
	}
	mu.Lock()
	defer mu.Unlock()
	if sets != before {
		t.Fatal("a binary secret was written to the clipboard")
	}
}

// Every secret call checks the ID before it reaches AWS.
func TestSecretCallsRefuseBadIDs(t *testing.T) {
	s := &AwsService{}
	ctx := context.Background()
	for _, id := range []string{"", "a\nb", strings.Repeat("x", 2049)} {
		for name, err := range map[string]error{
			"value":  func() error { _, err := s.AwsSecretValue(ctx, "p", "us-east-1", id); return err }(),
			"copy":   s.AwsSecretCopy(ctx, "p", "us-east-1", id),
			"put":    s.AwsSecretPut(ctx, "p", "us-east-1", id, "v"),
			"delete": s.AwsSecretDelete(ctx, "p", "us-east-1", id, 7),
		} {
			if err == nil || !strings.Contains(err.Error(), "not a secret name or ARN") {
				t.Errorf("%s(%q) = %v", name, id, err)
			}
		}
	}
}
