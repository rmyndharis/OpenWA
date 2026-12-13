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
	var dto OpenAPIUpdateSessionProxyDto
	if err := json.Unmarshal([]byte(`{"proxyUrl":"http://p"}`), &dto); err != nil {
		t.Fatalf("unmarshal value: %v", err)
	}
	if dto.ProxyURL == nil || dto.ProxyURL.Null || dto.ProxyURL.Value != "http://p" {
		t.Fatalf("unexpected ProxyURL after value unmarshal: %+v", dto.ProxyURL)
	}

	var direct OpenAPINullable[string]
	if err := json.Unmarshal([]byte(`"hello"`), &direct); err != nil {
		t.Fatalf("unmarshal direct value: %v", err)
	}
	if direct.Null || direct.Value != "hello" {
		t.Fatalf("unexpected direct value: %+v", direct)
	}

	if err := json.Unmarshal([]byte(` null `), &direct); err != nil {
		t.Fatalf("unmarshal direct null: %v", err)
	}
	if !direct.Null || direct.Value != "" {
		t.Fatalf("unexpected direct null: %+v", direct)
	}

	if err := json.Unmarshal([]byte(`123`), &direct); err == nil {
		t.Fatal("expected error unmarshaling wrong JSON type into OpenAPINullable[string]")
	}
}
