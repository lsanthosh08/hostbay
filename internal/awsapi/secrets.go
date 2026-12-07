package awsapi

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
)

// Secret is a Secrets Manager secret as the AWS tab lists it, without its
// value. LastChanged is in Unix milliseconds, 0 when AWS gave none.
type Secret struct {
	Name        string `json:"name"`
	ARN         string `json:"arn"`
	Description string `json:"description"`
	LastChanged int64  `json:"lastChanged"`
	Rotation    bool   `json:"rotation"`
}

// SecretValue is a secret's current value. A binary secret's bytes are not
// returned: Binary is set instead.
type SecretValue struct {
	Text   string `json:"text"`
	Binary bool   `json:"binary"`
}

const smTarget = "secretsmanager."

// Secrets lists the region's secrets, following every page. Secrets
// already scheduled for deletion are left out, as the console does.
func (c *Client) Secrets(ctx context.Context) ([]Secret, error) {
	var out []Secret
	in := map[string]any{"MaxResults": 100}
	for {
		var r struct {
			SecretList []struct {
				Name, ARN, Description string
				LastChangedDate        float64
				RotationEnabled        bool
			}
			NextToken string
		}
		if err := c.jsonCall(ctx, "secretsmanager", smTarget+"ListSecrets", in, &r); err != nil {
			return nil, err
		}
		for _, s := range r.SecretList {
			out = append(out, Secret{Name: s.Name, ARN: s.ARN, Description: s.Description, LastChanged: int64(s.LastChangedDate * 1000), Rotation: s.RotationEnabled})
		}
		if r.NextToken == "" {
			return out, nil
		}
		in["NextToken"] = r.NextToken
	}
}

// SecretValue reads a secret's current value; id is its name or ARN.
func (c *Client) SecretValue(ctx context.Context, id string) (SecretValue, error) {
	var r struct {
		SecretString string
		SecretBinary []byte
	}
	if err := c.jsonCall(ctx, "secretsmanager", smTarget+"GetSecretValue", map[string]any{"SecretId": id}, &r); err != nil {
		return SecretValue{}, err
	}
	return SecretValue{Text: r.SecretString, Binary: r.SecretBinary != nil}, nil
}

// CreateSecret creates a secret holding a text value.
func (c *Client) CreateSecret(ctx context.Context, name, description, value string) error {
	in := map[string]any{"Name": name, "SecretString": value, "ClientRequestToken": requestToken()}
	if description != "" {
		in["Description"] = description
	}
	var r struct{}
	return c.jsonCall(ctx, "secretsmanager", smTarget+"CreateSecret", in, &r)
}

// PutSecretValue makes value the secret's current value.
func (c *Client) PutSecretValue(ctx context.Context, id, value string) error {
	var r struct{}
	return c.jsonCall(ctx, "secretsmanager", smTarget+"PutSecretValue", map[string]any{"SecretId": id, "SecretString": value, "ClientRequestToken": requestToken()}, &r)
}

// DeleteSecret schedules the secret's deletion after a recovery window of
// 7 to 30 days, during which it can still be restored. Hostbay never
// deletes one without that window.
func (c *Client) DeleteSecret(ctx context.Context, id string, days int) error {
	if days < 7 || days > 30 {
		return fmt.Errorf("the recovery window is 7 to 30 days, not %d", days)
	}
	var r struct{}
	return c.jsonCall(ctx, "secretsmanager", smTarget+"DeleteSecret", map[string]any{"SecretId": id, "RecoveryWindowInDays": days}, &r)
}

// requestToken is a new idempotency token, so a retried create or put is
// not applied twice.
func requestToken() string {
	b := make([]byte, 16)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// ValidSecretID reports a usable secret name or ARN: Secrets Manager names
// are at most 512 characters and ARNs a little longer.
func ValidSecretID(id string) bool {
	if id == "" || len(id) > 2048 {
		return false
	}
	for _, r := range id {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}
