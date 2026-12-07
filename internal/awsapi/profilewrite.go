package awsapi

import (
	"bytes"
	"cmp"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// ProfileForm is a profile as the profile editor shows and saves it. The
// secret access key only goes in: ReadProfile never fills it, HasSecret
// says whether one is stored, and a blank one on save keeps that one.
type ProfileForm struct {
	Name   string `json:"name"`
	Kind   string `json:"kind"` // "sso", "keys", or "other" (only the region can change)
	Region string `json:"region"`

	SSOStartURL  string `json:"ssoStartUrl"`
	SSORegion    string `json:"ssoRegion"`
	SSOAccountID string `json:"ssoAccountId"`
	SSORoleName  string `json:"ssoRoleName"`
	// SSOSession is the shared sso-session section the profile uses, if any.
	// Its start URL and SSO region are shown but not written, since other
	// profiles use the same section.
	SSOSession string `json:"ssoSession,omitempty"`

	AccessKeyID     string `json:"accessKeyId"`
	SecretAccessKey string `json:"secretAccessKey,omitempty"`
	HasSecret       bool   `json:"hasSecret"`
}

var (
	profileNameRE = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$`)
	accountRE     = regexp.MustCompile(`^\d{12}$`)
	roleNameRE    = regexp.MustCompile(`^[\w+=,.@-]{1,64}$`)
	accessKeyRE   = regexp.MustCompile(`^[A-Z0-9]{16,128}$`)
)

// ssoKeys and keyKeys are the settings of each kind, removed when a profile
// switches to the other kind.
var (
	ssoKeys = []string{"sso_session", "sso_start_url", "sso_region", "sso_account_id", "sso_role_name"}
	keyKeys = []string{"aws_access_key_id", "aws_secret_access_key", "aws_session_token"}
)

// ReadProfile gives a profile's settings for the editor.
func ReadProfile(name string) (ProfileForm, error) {
	sections, config, err := profileSections()
	if err != nil {
		return ProfileForm{}, err
	}
	k, ok := sections[name]
	if !ok {
		return ProfileForm{}, fmt.Errorf("profile %s is not in the AWS config files", name)
	}
	f := ProfileForm{
		Name: name, Kind: profileKind(k), Region: k["region"],
		SSOStartURL: k["sso_start_url"], SSORegion: k["sso_region"], SSOAccountID: k["sso_account_id"], SSORoleName: k["sso_role_name"],
		SSOSession:  k["sso_session"],
		AccessKeyID: k["aws_access_key_id"], HasSecret: k["aws_secret_access_key"] != "",
	}
	if f.SSOSession != "" {
		s := config["sso-session "+f.SSOSession]
		f.SSOStartURL, f.SSORegion = s["sso_start_url"], s["sso_region"]
	}
	return f, nil
}

// SaveProfile creates a profile, or changes one of kind sso or keys, or
// the region of one of kind other. SSO settings and the region go in the
// config file and keys in the credentials file, as the AWS CLI writes them.
func SaveProfile(f ProfileForm, create bool) error {
	sections, _, err := profileSections()
	if err != nil {
		return err
	}
	old, exists := sections[f.Name]
	switch {
	case create && !profileNameRE.MatchString(f.Name):
		return fmt.Errorf("a profile name can use only letters, digits, dot, dash and underscore, and cannot start with a dot or dash")
	case create && exists:
		return fmt.Errorf("profile %s already exists", f.Name)
	case !create && !exists:
		return fmt.Errorf("profile %s is not in the AWS config files", f.Name)
	}
	oldKind := profileKind(old)
	switch {
	case create && f.Kind != "sso" && f.Kind != "keys":
		return errors.New("a new profile uses AWS SSO or an access key")
	case !create && oldKind == "other" && f.Kind != "other":
		return fmt.Errorf("profile %s assumes a role or runs a process; Hostbay changes only its region", f.Name)
	case !create && oldKind != "other" && f.Kind != "sso" && f.Kind != "keys":
		return errors.New("unknown profile kind: " + f.Kind)
	}
	if err := checkForm(f, old, create); err != nil {
		return err
	}

	credentialsFile, configFile := configFiles()
	cfg, err := readINIFile(configFile)
	if err != nil {
		return err
	}
	cred, err := readINIFile(credentialsFile)
	if err != nil {
		return err
	}
	cfgBefore, credBefore := cfg.bytes(), cred.bytes()
	inCfg, inCred := configSection(f.Name), credentialsSection(f.Name)
	setOrDel := func(file *iniFile, s section, key, value string) {
		if value == "" {
			file.del(s, key)
		} else {
			file.set(s, key, value)
		}
	}

	switch f.Kind {
	case "sso":
		setOrDel(cfg, inCfg, "region", f.Region)
		if old["sso_session"] == "" {
			cfg.set(inCfg, "sso_start_url", f.SSOStartURL)
			cfg.set(inCfg, "sso_region", f.SSORegion)
		}
		cfg.set(inCfg, "sso_account_id", f.SSOAccountID)
		cfg.set(inCfg, "sso_role_name", f.SSORoleName)
		for _, k := range keyKeys {
			cfg.del(inCfg, k)
			cred.del(inCred, k)
		}
	case "keys":
		setOrDel(cfg, inCfg, "region", f.Region)
		for _, k := range ssoKeys {
			cfg.del(inCfg, k)
		}
		// The whole key set moves to the credentials file, the kept secret
		// included: the SDK refuses a profile whose key ID and secret sit
		// in different files. A session token belongs to the old pair, so
		// a new pair drops it.
		token := old["aws_session_token"]
		if f.SecretAccessKey != "" || f.AccessKeyID != old["aws_access_key_id"] {
			token = ""
		}
		for _, k := range keyKeys {
			cfg.del(inCfg, k)
		}
		cred.set(inCred, "aws_access_key_id", f.AccessKeyID)
		cred.set(inCred, "aws_secret_access_key", cmp.Or(f.SecretAccessKey, old["aws_secret_access_key"]))
		setOrDel(cred, inCred, "aws_session_token", token)
	case "other":
		setOrDel(cfg, inCfg, "region", f.Region)
	}
	return writeChanged(configFile, cfg, cfgBefore, credentialsFile, cred, credBefore)
}

// checkForm refuses values that are malformed, or that could end a line
// and so add a key or a section of their own.
func checkForm(f ProfileForm, old map[string]string, create bool) error {
	for _, v := range []string{f.Region, f.SSOStartURL, f.SSORegion, f.SSOAccountID, f.SSORoleName, f.AccessKeyID, f.SecretAccessKey} {
		if strings.ContainsAny(v, "\r\n") {
			return errors.New("a profile setting cannot span lines")
		}
	}
	if f.Region != "" && !ValidRegion(f.Region) {
		return errors.New("not an AWS region: " + f.Region)
	}
	switch f.Kind {
	case "sso":
		if old["sso_session"] == "" {
			u, err := url.Parse(f.SSOStartURL)
			if err != nil || u.Scheme != "https" || u.Host == "" {
				return errors.New("the SSO start URL must be an https:// address")
			}
			if !ValidRegion(f.SSORegion) {
				return errors.New("not an AWS region: " + f.SSORegion)
			}
		}
		if !accountRE.MatchString(f.SSOAccountID) {
			return errors.New("an AWS account ID is 12 digits")
		}
		if !roleNameRE.MatchString(f.SSORoleName) {
			return errors.New("not an IAM role name: " + f.SSORoleName)
		}
	case "keys":
		if !accessKeyRE.MatchString(f.AccessKeyID) {
			return errors.New("an access key ID is 16 or more capital letters and digits")
		}
		if strings.ContainsAny(f.SecretAccessKey, " \t") {
			return errors.New("a secret access key has no spaces")
		}
		// A secret belongs to one key ID, so a new key ID needs its own.
		if f.SecretAccessKey == "" && (create || old["aws_secret_access_key"] == "" || f.AccessKeyID != old["aws_access_key_id"]) {
			return errors.New("enter the secret access key")
		}
	}
	return nil
}

// DeleteProfile removes every section of the profile from both files.
// sso-session sections stay, since other profiles may use them.
func DeleteProfile(name string) error {
	credentialsFile, configFile := configFiles()
	cfg, err := readINIFile(configFile)
	if err != nil {
		return err
	}
	cred, err := readINIFile(credentialsFile)
	if err != nil {
		return err
	}
	cfgBefore, credBefore := cfg.bytes(), cred.bytes()
	inCfg := cfg.removeSections(configSection(name))
	inCred := cred.removeSections(credentialsSection(name))
	if !inCfg && !inCred {
		return fmt.Errorf("profile %s is not in the AWS config files", name)
	}
	return writeChanged(configFile, cfg, cfgBefore, credentialsFile, cred, credBefore)
}

// writeChanged writes each file whose content changed, the credentials
// file first so a profile is never left pointing at keys not yet written.
func writeChanged(configFile string, cfg *iniFile, cfgBefore []byte, credentialsFile string, cred *iniFile, credBefore []byte) error {
	if b := cred.bytes(); !bytes.Equal(b, credBefore) {
		if err := writeAWSFile(credentialsFile, b, true); err != nil {
			return err
		}
	}
	if b := cfg.bytes(); !bytes.Equal(b, cfgBefore) {
		return writeAWSFile(configFile, b, false)
	}
	return nil
}
