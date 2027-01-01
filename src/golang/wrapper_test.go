package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"
)

// CallApi stands in for the provider compiled alongside wrapper.go.
func CallApi(prompt string, options, context map[string]any) (map[string]any, error) {
	switch prompt {
	case "fail":
		return nil, errors.New("provider failed")
	case "unserializable":
		return map[string]any{"output": make(chan int)}, nil
	}
	return map[string]any{"output": prompt, "model": options["model"], "vars": context["vars"]}, nil
}

func TestMain(m *testing.M) {
	// Exercise the wrapper's real argv, stdout and exit status.
	if len(os.Args) > 1 && os.Args[1] == "provider.go" {
		main()
		return
	}
	os.Exit(m.Run())
}

func wrapper(args ...string) *exec.Cmd {
	return exec.Command(os.Args[0], append([]string{"provider.go"}, args...)...)
}

func TestCallApi(t *testing.T) {
	for _, tt := range []struct{ name, args, prompt string }{
		{
			"call_api",
			`["[{\"role\":\"user\",\"content\":\"What's your name?\"}]\n世界",{"model":"chat"},{"vars":{"lang":"ja"}}]`,
			"[{\"role\":\"user\",\"content\":\"What's your name?\"}]\n世界",
		},
		{"CallApi", `["",{"model":"chat"},{"vars":{"lang":"ja"}}]`, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			output, err := wrapper(tt.name, tt.args).Output()
			if err != nil {
				t.Fatalf("%v: %s", err, output)
			}
			var got map[string]any
			if err := json.Unmarshal(output, &got); err != nil {
				t.Fatalf("%v: %s", err, output)
			}
			want := map[string]any{"output": tt.prompt, "model": "chat", "vars": map[string]any{"lang": "ja"}}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("got %v, want %v", got, want)
			}
		})
	}
}

func TestWrapperErrors(t *testing.T) {
	for _, tt := range []struct {
		args    []string
		message string
	}{
		{[]string{"call_api"}, "Usage:"},
		{[]string{"call_api", "not json"}, "Error parsing JSON arguments"},
		{[]string{"unknown", `["ok",{},{}]`}, "Unknown function: unknown"},
		{[]string{"call_api", `["fail",{},{}]`}, "provider failed"},
		{[]string{"call_api", `["unserializable",{},{}]`}, "Error marshaling result"},
	} {
		t.Run(tt.message, func(t *testing.T) {
			output, err := wrapper(tt.args...).CombinedOutput()
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) || !strings.Contains(string(output), tt.message) {
				t.Errorf("expected failure containing %q, got %v: %s", tt.message, err, output)
			}
		})
	}
}
