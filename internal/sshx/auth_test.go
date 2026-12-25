package sshx

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/crypto/ssh"
)

func TestKeyboardInteractivePassword(t *testing.T) {
	ch := keyboardInteractivePassword("secret-pw")

	// Zero questions returns cleanly with no answers.
	if ans, err := ch("", "", nil, nil); err != nil || len(ans) != 0 {
		t.Fatalf("empty challenge = %v, %v", ans, err)
	}
	// Single hidden password prompt is answered.
	ans, err := ch("", "", []string{"Password: "}, []bool{false})
	if err != nil || len(ans) != 1 || ans[0] != "secret-pw" {
		t.Fatalf("password challenge = %v, %v", ans, err)
	}
	// Echoed prompt or OTP/2FA prompt must NOT receive the password.
	if _, err := ch("", "", []string{"Password: "}, []bool{true}); err == nil {
		t.Fatal("answered an echoed password prompt")
	}
	if _, err := ch("", "", []string{"Verification code: "}, []bool{false}); err == nil {
		t.Fatal("answered a non-password OTP prompt")
	}
	// Multi-question prompts are refused.
	if _, err := ch("", "", []string{"Password: ", "OTP: "}, []bool{false, false}); err == nil {
		t.Fatal("answered a multi-question prompt")
	}
}

func TestLoadSignerPairsUserCertificate(t *testing.T) {
	dir := t.TempDir()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	_, caPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	caSigner, err := ssh.NewSignerFromKey(caPriv)
	if err != nil {
		t.Fatal(err)
	}
	sshPub, err := ssh.NewPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	cert := &ssh.Certificate{
		Key:      sshPub,
		CertType: ssh.UserCert,
		KeyId:    "test-user",
	}
	if err := cert.SignCert(rand.Reader, caSigner); err != nil {
		t.Fatal(err)
	}
	block, err := ssh.MarshalPrivateKey(priv, "test")
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(dir, "id_ed25519")
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(block), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPath+"-cert.pub", ssh.MarshalAuthorizedKey(cert), 0o644); err != nil {
		t.Fatal(err)
	}

	signer, err := loadSigner(Auth{KeyPath: keyPath})
	if err != nil {
		t.Fatalf("loadSigner: %v", err)
	}
	if !strings.Contains(signer.PublicKey().Type(), "cert-v01") {
		t.Fatalf("signer public key type = %q, want cert-v01", signer.PublicKey().Type())
	}
}
