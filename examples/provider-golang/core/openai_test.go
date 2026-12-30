package core

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sashabaranov/go-openai"
)

func TestCreateCompletion(t *testing.T) {
	efforts := make(chan string, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request openai.ChatCompletionRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("decode request: %v", err)
		}
		if r.Method != http.MethodPost || r.URL.Path != "/chat/completions" || request.Model != "gpt-5.4-mini" {
			t.Errorf("unexpected request: %s %s model=%q", r.Method, r.URL.Path, request.Model)
		}
		if len(request.Messages) != 1 || request.Messages[0].Role != "user" || request.Messages[0].Content != "Say hello" {
			t.Errorf("messages=%+v", request.Messages)
		}
		w.Header().Set("Content-Type", "application/json")
		efforts <- request.ReasoningEffort
		if request.ReasoningEffort == "invalid" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"message":"Unsupported reasoning effort","type":"invalid_request_error"}}`))
			return
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"Hello"}}]}`))
	}))
	defer server.Close()
	config := openai.DefaultConfig("offline-test-key")
	config.BaseURL = server.URL
	client := &Client{api: openai.NewClientWithConfig(config)}
	for _, effort := range []string{"low", "medium", "high"} {
		t.Run(effort, func(t *testing.T) {
			output, err := client.CreateCompletion("Say hello", effort)
			if err != nil || output != "Hello" {
				t.Fatalf("output=%q error=%v", output, err)
			}
			select {
			case actualEffort := <-efforts:
				if actualEffort != effort {
					t.Errorf("effort=%q, want %q", actualEffort, effort)
				}
			default:
				t.Errorf("missing completion request for effort %q", effort)
			}
		})
	}
	output, err := client.CreateCompletion("Say hello", "invalid")
	if err == nil || !strings.Contains(err.Error(), "Unsupported reasoning effort") || output != "" {
		t.Fatalf("output=%q error=%v", output, err)
	}
}
