package awsapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type jsonReq struct {
	target, contentType, auth string
	body                      map[string]any
}

// fakeJSON serves canned JSON 1.1 replies by X-Amz-Target and records each
// request. A reply starting with "!" is sent as an HTTP 400 error.
func fakeJSON(t *testing.T, replies map[string][]string) *[]jsonReq {
	t.Helper()
	var got []jsonReq
	calls := map[string]int{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		req := jsonReq{target: r.Header.Get("X-Amz-Target"), contentType: r.Header.Get("Content-Type"), auth: r.Header.Get("Authorization")}
		json.Unmarshal(b, &req.body)
		got = append(got, req)
		list := replies[req.target]
		if len(list) == 0 {
			http.Error(w, "unexpected "+req.target, http.StatusBadRequest)
			return
		}
		body := list[min(calls[req.target], len(list)-1)]
		calls[req.target]++
		if strings.HasPrefix(body, "!") {
			w.WriteHeader(http.StatusBadRequest)
			body = body[1:]
		}
		w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	old := endpoint
	endpoint = func(service, region string) string { return srv.URL + "/" + service + "/" + region }
	t.Cleanup(func() { endpoint = old })
	return &got
}

func TestSecretsListsEveryPage(t *testing.T) {
	c := testClient(t)
	got := fakeJSON(t, map[string][]string{"secretsmanager.ListSecrets": {
		`{"SecretList":[{"Name":"app/db","ARN":"arn:aws:secretsmanager:us-east-1:123456789012:secret:app/db-AbCdEf","Description":"db login","LastChangedDate":1.7e9,"RotationEnabled":true}],"NextToken":"p2"}`,
		`{"SecretList":[{"Name":"app/api","ARN":"arn:aws:secretsmanager:us-east-1:123456789012:secret:app/api-XyZ"}]}`,
	}})
	ss, err := c.Secrets(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(ss) != 2 || ss[0].Name != "app/db" || ss[0].Description != "db login" || !ss[0].Rotation || ss[0].LastChanged != 1.7e12 || ss[1].Rotation || ss[1].LastChanged != 0 {
		t.Fatalf("secrets = %+v", ss)
	}
	r := (*got)[0]
	if r.contentType != "application/x-amz-json-1.1" || !strings.Contains(r.auth, "/us-east-1/secretsmanager/aws4_request") {
		t.Fatalf("request = %+v", r)
	}
	if (*got)[1].body["NextToken"] != "p2" {
		t.Fatalf("second page asked with %v", (*got)[1].body)
	}
}

func TestSecretValueAndChanges(t *testing.T) {
	c := testClient(t)
	got := fakeJSON(t, map[string][]string{
		"secretsmanager.GetSecretValue": {`{"Name":"app/db","SecretString":"s3cr3t"}`, `{"Name":"app/bin","SecretBinary":"AAEC"}`},
		"secretsmanager.CreateSecret":   {`{"Name":"app/new"}`},
		"secretsmanager.PutSecretValue": {`{"Name":"app/db"}`},
		"secretsmanager.DeleteSecret":   {`{"Name":"app/db","DeletionDate":1.7e9}`},
	})
	ctx := context.Background()
	if v, err := c.SecretValue(ctx, "app/db"); err != nil || v.Text != "s3cr3t" || v.Binary {
		t.Fatalf("value = %+v, %v", v, err)
	}
	if v, err := c.SecretValue(ctx, "app/bin"); err != nil || v.Text != "" || !v.Binary {
		t.Fatalf("binary value = %+v, %v", v, err)
	}
	if err := c.CreateSecret(ctx, "app/new", "a note", "v1"); err != nil {
		t.Fatal(err)
	}
	if err := c.PutSecretValue(ctx, "app/db", "v2"); err != nil {
		t.Fatal(err)
	}
	if err := c.DeleteSecret(ctx, "app/db", 3); err == nil {
		t.Fatal("deleted with a 3-day recovery window")
	}
	if err := c.DeleteSecret(ctx, "app/db", 7); err != nil {
		t.Fatal(err)
	}
	reqs := *got
	create, put, del := reqs[2].body, reqs[3].body, reqs[4].body
	if create["Name"] != "app/new" || create["Description"] != "a note" || create["SecretString"] != "v1" || len(create["ClientRequestToken"].(string)) != 32 {
		t.Errorf("create = %v", create)
	}
	if put["SecretId"] != "app/db" || put["SecretString"] != "v2" || len(put["ClientRequestToken"].(string)) != 32 || put["ClientRequestToken"] == create["ClientRequestToken"] {
		t.Errorf("put = %v", put)
	}
	if del["SecretId"] != "app/db" || del["RecoveryWindowInDays"] != float64(7) || del["ForceDeleteWithoutRecovery"] != nil {
		t.Errorf("delete = %v", del)
	}
}

func TestSecretsErrorCarriesCodeNotValue(t *testing.T) {
	c := testClient(t)
	fakeJSON(t, map[string][]string{"secretsmanager.PutSecretValue": {`!{"__type":"com.amazonaws.secretsmanager#ResourceNotFoundException","Message":"Secrets Manager can't find the specified secret."}`}})
	err := c.PutSecretValue(context.Background(), "app/missing", "do-not-echo-this")
	ae, ok := err.(*APIError)
	if !ok || ae.Code != "ResourceNotFoundException" || ae.Message != "Secrets Manager can't find the specified secret." || ae.Status != 400 {
		t.Fatalf("err = %#v", err)
	}
	if strings.Contains(err.Error(), "do-not-echo-this") {
		t.Fatal("the error repeats the value")
	}
}

func TestValidSecretID(t *testing.T) {
	for id, want := range map[string]bool{
		"app/db": true,
		"arn:aws:secretsmanager:us-east-1:123456789012:secret:app/db-AbCdEf": true,
		"":                        false,
		"a\nb":                    false,
		"a\x7fb":                  false,
		strings.Repeat("x", 2049): false,
	} {
		if ValidSecretID(id) != want {
			t.Errorf("ValidSecretID(%q) = %v", id, !want)
		}
	}
}
