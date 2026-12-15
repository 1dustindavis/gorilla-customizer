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
