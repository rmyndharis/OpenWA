package openwa

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

type redactionVectorFile struct {
	Version         int                   `json:"version"`
	MaxInputUnits   int                   `json:"maxInputUnits"`
	MaxStepsPerUnit int                   `json:"maxStepsPerUnit"`
	Cases           []redactionVectorCase `json:"cases"`
	Scaling         []redactionScaleCase  `json:"scaling"`
	Cap             []redactionCapCase    `json:"cap"`
}

type redactionVectorCase struct {
	ID         string            `json:"id"`
	Text       string            `json:"text"`
	RequestURL string            `json:"requestUrl"`
	Expect     string            `json:"expect"`
	Absent     []string          `json:"absent"`
	ExpectBy   map[string]string `json:"expectBy"`
}

type redactionScaleCase struct {
	ID    string `json:"id"`
	Unit  string `json:"unit"`
	Bytes int    `json:"bytes"`
}

type redactionCapCase struct {
	ID               string   `json:"id"`
	Description      string   `json:"description"`
	TotalBytes       int      `json:"totalBytes"`
	FillUnit         string   `json:"fillUnit"`
	Token            string   `json:"token"`
	InsertAt         int      `json:"insertAt"`
	ExpectPresent    []string `json:"expectPresent"`
	Absent           []string `json:"absent"`
	ExpectMarkerOnly bool     `json:"expectMarkerOnly"`
}

func loadRedactionVectors(t *testing.T) redactionVectorFile {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "redaction-vectors.json"))
	if err != nil {
		t.Fatalf("read redaction-vectors.json: %v", err)
	}
	var vf redactionVectorFile
	if err := json.Unmarshal(raw, &vf); err != nil {
		t.Fatalf("unmarshal redaction-vectors.json: %v", err)
	}
	if len(vf.Cases) == 0 || len(vf.Scaling) == 0 || len(vf.Cap) == 0 {
		t.Fatalf("expected non-empty cases, scaling, and cap sections")
	}
	return vf
}

func buildCapInput(c redactionCapCase) string {
	buf := make([]byte, c.TotalBytes)
	for i := 0; i < c.TotalBytes; {
		n := copy(buf[i:], c.FillUnit)
		i += n
	}
	copy(buf[c.InsertAt:], c.Token)
	return string(buf)
}

func TestRedactionVectors(t *testing.T) {
	vf := loadRedactionVectors(t)
	markerRe := regexp.MustCompile(` \[truncated \d+ bytes\]$`)

	for _, tc := range vf.Cases {
		t.Run("cases/"+tc.ID, func(t *testing.T) {
			got := redactMessageUrls(tc.Text, tc.RequestURL)
			if override, ok := tc.ExpectBy["go"]; ok {
				if got != override {
					t.Fatalf("got %q, want expectBy[go] %q", got, override)
				}
				return
			}
			if got != tc.Expect {
				t.Fatalf("got %q, want %q", got, tc.Expect)
			}
			for _, sub := range tc.Absent {
				if strings.Contains(got, sub) {
					t.Fatalf("output %q must not contain %q", got, sub)
				}
			}
		})
	}

	for _, sc := range vf.Scaling {
		t.Run("scaling/"+sc.ID, func(t *testing.T) {
			repeats := sc.Bytes / len(sc.Unit)
			if repeats < 1 {
				repeats = 1
			}
			text := strings.Repeat(sc.Unit, repeats)
			_, steps := redactMessageURLsCounted(text, "")
			limit := vf.MaxStepsPerUnit * len(text)
			if steps > limit {
				t.Fatalf("step count %d exceeded bound %d (%d * %d) for unit %q", steps, limit, vf.MaxStepsPerUnit, len(text), sc.Unit)
			}
		})
	}

	for _, cc := range vf.Cap {
		t.Run("cap/"+cc.ID, func(t *testing.T) {
			text := buildCapInput(cc)
			got := redactMessageUrls(text, "")
			if cc.ExpectMarkerOnly {
				want := fmt.Sprintf(" [truncated %d bytes]", cc.TotalBytes)
				if got != want {
					t.Fatalf("got %q, want %q", got, want)
				}
				return
			}
			if !markerRe.MatchString(got) {
				t.Fatalf("expected truncation marker suffix in output (len=%d)", len(got))
			}
			if len(got) > vf.MaxInputUnits+64 {
				t.Fatalf("capped output unexpectedly long: %d", len(got))
			}
			for _, sub := range cc.ExpectPresent {
				if !strings.Contains(got, sub) {
					t.Fatalf("expected output to contain %q", sub)
				}
			}
			for _, sub := range cc.Absent {
				if strings.Contains(got, sub) {
					t.Fatalf("expected output not to contain %q", sub)
				}
			}
		})
	}
}
