package openwa

import (
	"encoding/json"
	"testing"
)

func TestOpenAPIOptionalSliceMarshaling(t *testing.T) {
	empty := []string{}
	one := []string{"628111@c.us"}

	cases := []struct {
		name string
		in   any
		want string
	}{
		{
			name: "membership nil omits participants",
			in:   OpenAPIMembershipRequestActionDto{},
			want: `{}`,
		},
		{
			name: "membership empty slice marshals empty array",
			in:   OpenAPIMembershipRequestActionDto{Participants: &empty},
			want: `{"participants":[]}`,
		},
		{
			name: "membership populated slice marshals array",
			in:   OpenAPIMembershipRequestActionDto{Participants: &one},
			want: `{"participants":["628111@c.us"]}`,
		},
		{
			name: "create webhook nil events omits key",
			in:   OpenAPICreateWebhookDto{URL: "https://example.com/hook"},
			want: `{"url":"https://example.com/hook"}`,
		},
		{
			name: "create webhook empty events marshals empty array",
			in:   OpenAPICreateWebhookDto{URL: "https://example.com/hook", Events: &empty},
			want: `{"url":"https://example.com/hook","events":[]}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := json.Marshal(tc.in)
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			if string(got) != tc.want {
				t.Errorf("got %s, want %s", got, tc.want)
			}
		})
	}
}

func TestOpenAPIOptionalNullableMarshaling(t *testing.T) {
	emptyHeaders := map[string]any{}

	cases := []struct {
		name string
		in   any
		want string
	}{
		{
			name: "proxy omitted",
			in:   OpenAPIUpdateSessionProxyDto{},
			want: `{}`,
		},
		{
			name: "proxy explicit null",
			in:   OpenAPIUpdateSessionProxyDto{ProxyURL: OpenAPINull[string]()},
			want: `{"proxyUrl":null}`,
		},
		{
			name: "proxy concrete value",
			in:   OpenAPIUpdateSessionProxyDto{ProxyURL: OpenAPIValue("http://p")},
			want: `{"proxyUrl":"http://p"}`,
		},
		{
			name: "session config omitted",
			in:   OpenAPIUpdateSessionConfigDto{},
			want: `{}`,
		},
		{
			name: "session config explicit null and zero values",
			in: OpenAPIUpdateSessionConfigDto{
				AutoRejectCalls:      OpenAPIValue(false),
				MaxReconnectAttempts: OpenAPINull[int64](),
				LinkPreview:          OpenAPINull[bool](),
			},
			want: `{"autoRejectCalls":false,"maxReconnectAttempts":null,"linkPreview":null}`,
		},
		{
			name: "session config zero int preserved",
			in:   OpenAPIUpdateSessionConfigDto{MaxReconnectAttempts: OpenAPIValue(int64(0))},
			want: `{"maxReconnectAttempts":0}`,
		},
		{
			name: "webhook update clearing values",
			in: OpenAPIUpdateWebhookDto{
				Secret:  OpenAPINull[string](),
				Headers: &emptyHeaders,
				Filters: OpenAPINull[OpenAPIWebhookFiltersDto](),
			},
			want: `{"secret":null,"headers":{},"filters":null}`,
		},
		{
			name: "webhook update omitted",
			in:   OpenAPIUpdateWebhookDto{},
			want: `{}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := json.Marshal(tc.in)
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			if string(got) != tc.want {
				t.Errorf("got %s, want %s", got, tc.want)
			}
		})
	}
}

func TestOpenAPINullableUnmarshal(t *testing.T) {
	t.Run("absent field round-trip", func(t *testing.T) {
		var dto OpenAPIUpdateSessionProxyDto
		if err := json.Unmarshal([]byte(`{}`), &dto); err != nil {
			t.Fatalf("unmarshal absent: %v", err)
		}
		if dto.ProxyURL.IsSet() || dto.ProxyURL.IsNull() {
			t.Fatalf("expected absent ProxyURL, got %+v", dto.ProxyURL)
		}
		if v, ok := dto.ProxyURL.Get(); ok || v != "" {
			t.Fatalf("expected empty Get() on absent ProxyURL, got (%q, %v)", v, ok)
		}
		got, err := json.Marshal(dto)
		if err != nil {
			t.Fatalf("marshal absent: %v", err)
		}
		if string(got) != `{}` {
			t.Fatalf("round-trip absent: got %s, want {}", got)
		}
	})

	t.Run("explicit null round-trip", func(t *testing.T) {
		var dto OpenAPIUpdateSessionProxyDto
		if err := json.Unmarshal([]byte(`{"proxyUrl":null}`), &dto); err != nil {
			t.Fatalf("unmarshal explicit null: %v", err)
		}
		if !dto.ProxyURL.IsSet() || !dto.ProxyURL.IsNull() {
			t.Fatalf("expected explicit null ProxyURL, got %+v", dto.ProxyURL)
		}
		if v, ok := dto.ProxyURL.Get(); ok || v != "" {
			t.Fatalf("expected empty Get() on explicit null ProxyURL, got (%q, %v)", v, ok)
		}
		got, err := json.Marshal(dto)
		if err != nil {
			t.Fatalf("marshal explicit null: %v", err)
		}
		if string(got) != `{"proxyUrl":null}` {
			t.Fatalf("round-trip explicit null: got %s, want {\"proxyUrl\":null}", got)
		}
	})

	t.Run("concrete value round-trip", func(t *testing.T) {
		var dto OpenAPIUpdateSessionProxyDto
		if err := json.Unmarshal([]byte(`{"proxyUrl":"http://p"}`), &dto); err != nil {
			t.Fatalf("unmarshal value: %v", err)
		}
		if !dto.ProxyURL.IsSet() || dto.ProxyURL.IsNull() {
			t.Fatalf("expected set non-null ProxyURL, got %+v", dto.ProxyURL)
		}
		v, ok := dto.ProxyURL.Get()
		if !ok || v != "http://p" {
			t.Fatalf("unexpected Get() after value unmarshal: (%q, %v)", v, ok)
		}
		got, err := json.Marshal(dto)
		if err != nil {
			t.Fatalf("marshal value: %v", err)
		}
		if string(got) != `{"proxyUrl":"http://p"}` {
			t.Fatalf("round-trip value: got %s, want {\"proxyUrl\":\"http://p\"}", got)
		}
	})

	t.Run("overwrite set value with explicit null", func(t *testing.T) {
		dto := OpenAPIUpdateSessionProxyDto{ProxyURL: OpenAPIValue("http://old")}
		if err := json.Unmarshal([]byte(`{"proxyUrl":null}`), &dto); err != nil {
			t.Fatalf("unmarshal overwrite null: %v", err)
		}
		if !dto.ProxyURL.IsSet() || !dto.ProxyURL.IsNull() {
			t.Fatalf("expected explicit null after overwrite, got %+v", dto.ProxyURL)
		}
		if v, ok := dto.ProxyURL.Get(); ok || v != "" {
			t.Fatalf("expected empty Get() after overwrite, got (%q, %v)", v, ok)
		}
		got, err := json.Marshal(dto)
		if err != nil {
			t.Fatalf("marshal overwritten null: %v", err)
		}
		if string(got) != `{"proxyUrl":null}` {
			t.Fatalf("round-trip overwritten null: got %s, want {\"proxyUrl\":null}", got)
		}
	})

	t.Run("direct unmarshal and type mismatch", func(t *testing.T) {
		var direct OpenAPINullable[string]
		if err := json.Unmarshal([]byte(`"hello"`), &direct); err != nil {
			t.Fatalf("unmarshal direct value: %v", err)
		}
		v, ok := direct.Get()
		if !direct.IsSet() || direct.IsNull() || !ok || v != "hello" {
			t.Fatalf("unexpected direct value: %+v", direct)
		}

		if err := json.Unmarshal([]byte(` null `), &direct); err != nil {
			t.Fatalf("unmarshal direct null: %v", err)
		}
		if !direct.IsSet() || !direct.IsNull() {
			t.Fatalf("unexpected direct null: %+v", direct)
		}
		if v, ok := direct.Get(); ok || v != "" {
			t.Fatalf("expected empty Get() on direct null, got (%q, %v)", v, ok)
		}

		if err := json.Unmarshal([]byte(`123`), &direct); err == nil {
			t.Fatal("expected error unmarshaling wrong JSON type into OpenAPINullable[string]")
		}
	})
}
