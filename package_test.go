package main

import (
	"archive/zip"
	"bytes"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRunnerURL(t *testing.T) {
	const origin = "https://gorilla-customizer.1dustindavis.workers.dev"
	const job = "00000000-0000-4000-8000-000000000001"
	if got, err := runnerURL(origin, job, "claim"); err != nil || got != origin+"/runner/"+job+"/claim" {
		t.Fatalf("unexpected runner URL %q, error %v", got, err)
	}
	for _, other := range []string{"", "https://example.org", origin + "/", origin + "?test", origin + "#test", origin + ":443"} {
		if _, err := runnerURL(other, job, "claim"); err == nil {
			t.Errorf("accepted unexpected origin %q", other)
		}
	}
	if _, err := runnerURL(origin, "", "claim"); err == nil {
		t.Error("accepted empty job ID")
	}
}

func sample() Brand {
	b := Brand{"Example Catalog", make([]byte, side*side*4), 1}
	for i := range b.Pixels {
		b.Pixels[i] = 255
	}
	return b
}
func TestBoundaries(t *testing.T) {
	b := sample()
	for _, s := range []string{"", "abc\n", "App<xml>", "X & Co", strings.Repeat("s", 51), " App"} {
		if names.MatchString(s) {
			t.Fatal("accepted invalid name")
		}
	}
	for _, bad := range []int{-1, 0, 65536} {
		b.Revision = bad
		if _, err := b.changes(nil); err == nil {
			t.Fatal("invalid revision")
		}
	}
}
func TestPackage(t *testing.T) {
	base := os.Getenv("TEST_MSIX")
	if base == "" {
		t.Skip("set TEST_MSIX to the pinned MSIX")
	}
	if err := trusted(base); err != nil {
		t.Fatal(err)
	}
	b := sample()
	dir := t.TempDir()
	original, err := inventory(base, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	expected, err := inventory(base, dir, &b)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range original {
		_, logo := logos[k]
		if (v != expected[k]) != (logo || k == "AppxManifest.xml") {
			t.Fatalf("unexpected change %s", k)
		}
	}
	for k, size := range logos {
		raw, err := os.ReadFile(filepath.Join(dir, k))
		if err != nil {
			t.Fatal(err)
		}
		got, err := png.Decode(bytes.NewReader(raw))
		if err != nil || got.Bounds().Size() != size {
			t.Fatal("wrong logo")
		}
	}
	m, _ := os.ReadFile(filepath.Join(dir, "AppxManifest.xml"))
	if bytes.Count(m, []byte(b.Name)) != 3 || !bytes.Contains(m, []byte(release.Version+".1")) {
		t.Fatal("wrong name or revision")
	}
}
func TestTampering(t *testing.T) {
	build := func(entries ...string) string {
		path := filepath.Join(t.TempDir(), "test.zip")
		f, _ := os.Create(path)
		w := zip.NewWriter(f)
		for _, k := range entries {
			p, _ := w.Create(k)
			p.Write([]byte(k))
		}
		w.Close()
		f.Close()
		return path
	}
	good := build("gorilla.exe")
	h, err := inventory(good, "", nil)
	if err != nil || verify(h, good) != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{build("gorilla.exe", "other"), build("gorilla.exe", "GORILLA.EXE"), build("../test"), build("other")} {
		if verify(h, bad) == nil {
			t.Fatal("unexpected package accepted")
		}
	}
	h["gorilla.exe"] = [32]byte{}
	if verify(h, good) == nil {
		t.Fatal("changed executable accepted")
	}
}

// Same vector as the Worker test, including the account and normalized pixels.
func TestApproval(t *testing.T) {
	c := Claim{Brand: sample(), Version: "2.31.18", Owner: "3e67c8ecf034e08a52d039404f73b38e1109fcdada7732dda3fb9a59c1066658", Proof: "0cbf0f8219dba030648537e15e7a7a0a12bc0a92ffc3895793b7f608c1e45b56"}
	c.Name = "Example Center"
	key := strings.Repeat("a", 32)
	if !c.approved(key) {
		t.Fatal("valid proof refused")
	}
	c.Name = "Changed Center"
	if c.approved(key) {
		t.Fatal("name substitution")
	}
	c.Name = "Example Center"
	c.Pixels[0] = 0
	if c.approved(key) {
		t.Fatal("icon substitution")
	}
}
