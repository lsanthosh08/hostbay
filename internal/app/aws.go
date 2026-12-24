package app

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials/processcreds"
	"github.com/wailsapp/wails/v3/pkg/application"

	"hostbay/internal/apperr"
	"hostbay/internal/awsapi"
	"hostbay/internal/terminal"
)

// AwsService serves the AWS tab: the profiles in this computer's AWS
// config, and per profile and region the account, EC2 instances and RDS
// databases. It holds no session: every call names its profile and
// region. Credentials come from the AWS config and never leave Go. SSO sign-in and SSM shells run the user's aws program in a
// terminal tab with an argument list Go builds.
type AwsService struct {
	conns *ConnService
}

func NewAwsService(conns *ConnService) *AwsService {
	awsapi.ExtendPath()
	return &AwsService{conns: conns}
}

// AwsTools says whether the AWS CLI and the Session Manager plugin were
// found, so the tab can say what to install before a shell fails.
type AwsTools struct {
	CLI    bool `json:"cli"`
	Plugin bool `json:"plugin"`
}

// AwsRegionList is the regions to offer; Checked is false when the
// account's own list could not be read and a built-in one stands in.
type AwsRegionList struct {
	Regions []string `json:"regions"`
	Checked bool     `json:"checked"`
}

func (*AwsService) AwsProfiles() ([]awsapi.Profile, error) { return awsapi.Profiles() }

// AwsKnownRegions is the built-in region list; it calls nothing, so the
// tab can offer regions before the user connects.
func (*AwsService) AwsKnownRegions() []string { return awsapi.KnownRegions() }

func (*AwsService) AwsTools() AwsTools {
	_, err := awsapi.FindCLI()
	return AwsTools{CLI: err == nil, Plugin: awsapi.HasPlugin()}
}

func (s *AwsService) AwsAccount(ctx context.Context, profile, region string) (awsapi.Identity, error) {
	c, p, err := awsClient(ctx, profile, region)
	if err != nil {
		return awsapi.Identity{}, err
	}
	id, err := c.Identity(ctx)
	return id, awsErr(p, err)
}

func (s *AwsService) AwsRegions(ctx context.Context, profile, region string) (AwsRegionList, error) {
	c, p, err := awsClient(ctx, profile, region)
	if err != nil {
		return AwsRegionList{}, err
	}
	rs, checked, err := c.Regions(ctx)
	return AwsRegionList{Regions: rs, Checked: checked}, awsErr(p, err)
}

func (s *AwsService) AwsInstances(ctx context.Context, profile, region string) ([]awsapi.Instance, error) {
	c, p, err := awsClient(ctx, profile, region)
	if err != nil {
		return nil, err
	}
	is, err := c.Instances(ctx)
	return is, awsErr(p, err)
}

func (s *AwsService) AwsDatabases(ctx context.Context, profile, region string) ([]awsapi.Database, error) {
	c, p, err := awsClient(ctx, profile, region)
	if err != nil {
		return nil, err
	}
	dbs, err := c.Databases(ctx)
	return dbs, awsErr(p, err)
}

// AwsSecrets lists the region's Secrets Manager secrets, without values.
func (s *AwsService) AwsSecrets(ctx context.Context, profile, region string) ([]awsapi.Secret, error) {
	c, p, err := awsClient(ctx, profile, region)
	if err != nil {
		return nil, err
	}
	ss, err := c.Secrets(ctx)
	return ss, awsErr(p, err)
}

// AwsSecretValue reads one secret's value for the page, which asks for it
// only when the user clicks Reveal and keeps it only while it is shown.
// Hostbay neither logs nor stores it.
func (s *AwsService) AwsSecretValue(ctx context.Context, profile, region, id string) (awsapi.SecretValue, error) {
	c, p, err := secretClient(ctx, profile, region, id)
	if err != nil {
		return awsapi.SecretValue{}, err
	}
	v, err := c.SecretValue(ctx, id)
	return v, awsErr(p, err)
}

// secretClearAfter is how long a copied secret stays on the clipboard.
const secretClearAfter = 60 * time.Second

// awsClipboard is the system clipboard; tests replace it.
var awsClipboard = struct {
	set func(string) bool
	get func() (string, bool)
}{
	set: func(text string) bool { return application.Get().Clipboard.SetText(text) },
	get: func() (string, bool) { return application.Get().Clipboard.Text() },
}

// AwsSecretCopy puts a secret's value on the clipboard without sending it
// to the page, and clears the clipboard a minute later if it still holds
// that value.
func (s *AwsService) AwsSecretCopy(ctx context.Context, profile, region, id string) error {
	c, p, err := secretClient(ctx, profile, region, id)
	if err != nil {
		return err
	}
	v, err := c.SecretValue(ctx, id)
	if err != nil {
		return awsErr(p, err)
	}
	return copySecretValue(v)
}

func copySecretValue(v awsapi.SecretValue) error {
	if v.Binary {
		return errors.New("This secret holds binary data, which Hostbay does not show or copy.")
	}
	if !copyThenClear(v.Text, secretClearAfter) {
		return errors.New("The clipboard could not be written.")
	}
	return nil
}

// copied is the secret last put on the clipboard, until it is cleared.
// gen tells a stale timer from the current one.
var copied struct {
	sync.Mutex
	text  string
	gen   int
	timer *time.Timer
}

// copyThenClear puts text on the clipboard and empties the clipboard after
// a while, unless something else was copied since. A new copy restarts
// the wait, so a second copy of the same secret gets the full time.
func copyThenClear(text string, after time.Duration) bool {
	if !awsClipboard.set(text) {
		return false
	}
	copied.Lock()
	defer copied.Unlock()
	if copied.timer != nil {
		copied.timer.Stop()
	}
	copied.gen++
	gen := copied.gen
	copied.text = text
	copied.timer = time.AfterFunc(after, func() { clearCopied(gen) })
	return true
}

// clearCopied empties the clipboard if it still holds the secret copied
// as gen, or with gen 0 whatever secret was copied last. The lock is let
// go before the clipboard calls, which wait for the main thread.
func clearCopied(gen int) {
	copied.Lock()
	text := copied.text
	if text == "" || (gen != 0 && gen != copied.gen) {
		copied.Unlock()
		return
	}
	copied.text = ""
	copied.Unlock()
	if cur, ok := awsClipboard.get(); ok && cur == text {
		awsClipboard.set("")
	}
}

// ServiceShutdown clears a copied secret still on the clipboard when the
// app quits, since the timer that would clear it dies with the app.
func (*AwsService) ServiceShutdown() error {
	clearCopied(0)
	return nil
}

// AwsSecretCreate creates a secret; the tab has already confirmed it.
func (s *AwsService) AwsSecretCreate(ctx context.Context, profile, region, name, description, value string) error {
	c, p, err := secretClient(ctx, profile, region, name)
	if err != nil {
		return err
	}
	return awsErr(p, c.CreateSecret(ctx, name, description, value))
}

// AwsSecretPut gives a secret a new value; the tab has already confirmed it.
func (s *AwsService) AwsSecretPut(ctx context.Context, profile, region, id, value string) error {
	c, p, err := secretClient(ctx, profile, region, id)
	if err != nil {
		return err
	}
	return awsErr(p, c.PutSecretValue(ctx, id, value))
}

// AwsSecretDelete schedules a secret's deletion after days (7 to 30); the
// tab has already confirmed it.
func (s *AwsService) AwsSecretDelete(ctx context.Context, profile, region, id string, days int) error {
	c, p, err := secretClient(ctx, profile, region, id)
	if err != nil {
		return err
	}
	return awsErr(p, c.DeleteSecret(ctx, id, days))
}

func secretClient(ctx context.Context, profile, region, id string) (*awsapi.Client, awsapi.Profile, error) {
	if !awsapi.ValidSecretID(id) {
		return nil, awsapi.Profile{}, errors.New("not a secret name or ARN")
	}
	return awsClient(ctx, profile, region)
}

// AwsInstanceAction starts, stops or reboots an instance; the tab has
// already confirmed it with the user. Terminate is not offered.
func (s *AwsService) AwsInstanceAction(ctx context.Context, profile, region, id, action string) error {
	if action != "start" && action != "stop" && action != "reboot" {
		return errors.New("unknown instance action: " + action)
	}
	if !awsapi.ValidInstanceID(id) {
		return errors.New("not an EC2 instance ID: " + id)
	}
	c, p, err := awsClient(ctx, profile, region)
	if err != nil {
		return err
	}
	return awsErr(p, c.InstanceAction(ctx, id, action))
}

// AwsShell opens an SSM shell on an instance through the aws program, in a
// terminal owned by owner, and returns its ID.
func (s *AwsService) AwsShell(ctx context.Context, owner, profile, region, id string, cols, rows int) (string, error) {
	p, err := awsProfile(profile)
	if err != nil {
		return "", err
	}
	if !awsapi.ValidRegion(region) {
		return "", errors.New("not an AWS region: " + region)
	}
	if !awsapi.ValidInstanceID(id) {
		return "", errors.New("not an EC2 instance ID: " + id)
	}
	return s.runCLI(owner, awsapi.ShellArgs(p.Name, region, id), cols, rows)
}

// AwsSignIn runs aws sso login for the profile holding profile's SSO
// settings, in a terminal owned by owner, and returns its ID.
func (s *AwsService) AwsSignIn(ctx context.Context, owner, profile string, cols, rows int) (string, error) {
	p, err := awsProfile(profile)
	if err != nil {
		return "", err
	}
	args, err := signInArgs(p)
	if err != nil {
		return "", err
	}
	return s.runCLI(owner, args, cols, rows)
}

func signInArgs(p awsapi.Profile) ([]string, error) {
	if p.SSORoot == "" {
		return nil, fmt.Errorf("profile %s does not use AWS SSO", p.Name)
	}
	if strings.HasPrefix(p.SSORoot, "-") {
		return nil, fmt.Errorf("invalid AWS SSO profile name %q", p.SSORoot)
	}
	return awsapi.LoginArgs(p.SSORoot), nil
}

// AwsProfileGet gives a profile's settings for the editor; never its
// secret access key.
func (*AwsService) AwsProfileGet(name string) (awsapi.ProfileForm, error) {
	f, err := awsapi.ReadProfile(name)
	f.SecretAccessKey = ""
	return f, err
}

// AwsProfileSave creates or changes a profile in the AWS config and
// credentials files; the tab has the user's form, and asks before writing.
func (*AwsService) AwsProfileSave(f awsapi.ProfileForm, create bool) error {
	return awsapi.SaveProfile(f, create)
}

// AwsProfileDelete removes a profile from both AWS files; the tab has
// already confirmed it with the user.
func (*AwsService) AwsProfileDelete(name string) error { return awsapi.DeleteProfile(name) }

// AwsSignOut runs aws sso logout, which ends every SSO sign-in on this
// computer, then drops the credentials Hostbay kept, so nothing still
// signs requests with them.
func (*AwsService) AwsSignOut(ctx context.Context) error {
	defer awsapi.ForgetCredentials()
	cli, err := awsapi.FindCLI()
	if err != nil {
		return errors.New("The AWS CLI was not found on this computer. Install AWS CLI version 2, then try again.")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, cli, awsapi.LogoutArgs()...)
	cmd.Env = awsapi.CLIEnv(cli)
	awsapi.HideWindow(cmd)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("aws sso logout failed: %s", cmp.Or(strings.TrimSpace(string(out)), err.Error()))
	}
	return nil
}

// runCLI runs the aws program with args, never through a shell.
func (s *AwsService) runCLI(owner string, args []string, cols, rows int) (string, error) {
	cli, err := awsapi.FindCLI()
	if err != nil {
		return "", errors.New("The AWS CLI was not found on this computer. Install AWS CLI version 2, then try again.")
	}
	t, err := terminal.OpenCommand(cli, args, awsapi.CLIEnv(cli), cols, rows)
	if err != nil {
		return "", err
	}
	return s.conns.terms.Open(owner, t), nil
}

// awsProfile finds a profile by name in the AWS config files. A name that
// looks like a flag is refused, since it is passed to the aws program.
func awsProfile(name string) (awsapi.Profile, error) {
	if name == "" || strings.HasPrefix(name, "-") {
		return awsapi.Profile{}, fmt.Errorf("%q is not a profile name Hostbay can use", name)
	}
	ps, err := awsapi.Profiles()
	if err != nil {
		return awsapi.Profile{}, err
	}
	for _, p := range ps {
		if p.Name == name {
			return p, nil
		}
	}
	return awsapi.Profile{}, fmt.Errorf("profile %s is not in the AWS config files", name)
}

func awsClient(ctx context.Context, profile, region string) (*awsapi.Client, awsapi.Profile, error) {
	p, err := awsProfile(profile)
	if err != nil {
		return nil, p, err
	}
	if !awsapi.ValidRegion(region) {
		return nil, p, errors.New("not an AWS region: " + region)
	}
	if p.MFA {
		return nil, p, mfaErr(p)
	}
	c, err := awsapi.New(ctx, p.Name, region)
	if err != nil {
		return nil, p, awsErr(p, err)
	}
	return c, p, nil
}

func mfaErr(p awsapi.Profile) error {
	return fmt.Errorf("Profile %s assumes a role that needs an MFA code, which Hostbay does not ask for yet.", p.Name)
}

// awsErr turns a credentials failure into what the tab can show and act
// on. An SSO sign-in that is missing or expired is AWSSignIn. A
// credential_process failure gets a fixed message, since the SDK's text
// can repeat what the process printed, secret key included. AWS refusing
// a call passes through.
func awsErr(p awsapi.Profile, err error) error {
	var ce *awsapi.CredentialsError
	if err == nil || !errors.As(err, &ce) {
		return err
	}
	var proc *processcreds.ProviderError
	var mfa config.AssumeRoleTokenProviderNotSetError
	switch {
	case errors.As(err, &proc):
		return fmt.Errorf("The credential_process of profile %s failed or printed something Hostbay could not read. Run it in a terminal to see why.", p.Name)
	case errors.As(err, &mfa):
		return mfaErr(p)
	}
	if need, at := awsapi.SignInNeeded(p); need {
		e := apperr.New(apperr.AWSSignIn, fmt.Sprintf("The AWS SSO sign-in for profile %s is missing or expired.", p.SSORoot)).With("profile", p.SSORoot)
		if at != "" {
			e = e.With("expiresAt", at)
		}
		return e
	}
	return fmt.Errorf("Profile %s: %v", p.Name, ce.Err)
}
