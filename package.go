package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"

	"golang.org/x/image/draw"
)

var release struct{ Version, SHA256 string }

var versionPattern = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)

var names = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9 ._()-]{1,48}[A-Za-z0-9)]$`)
var logos = map[string]image.Point{
	"Assets/Square150x150Logo.scale-200.png":                    {300, 300},
	"Assets/Square44x44Logo.scale-200.png":                      {88, 88},
	"Assets/Square44x44Logo.targetsize-24_altform-unplated.png": {24, 24},
	"Assets/StoreLogo.png":                                      {50, 50},
	"Assets/Wide310x150Logo.scale-200.png":                      {620, 300},
}

type Brand struct {
	Name     string
	Pixels   []byte
	Revision int
}

const side = 300

func (b Brand) changes(manifest []byte) (map[string][]byte, error) {
	if !names.MatchString(b.Name) || len(b.Pixels) != side*side*4 || b.Revision < 1 || b.Revision > 65535 {
		return nil, errors.New("invalid branding or revision")
	}
	// The exact source package is pinned. Refuse unexpected manifest layouts.
	m := string(manifest)
	if !strings.Contains(m, `<Identity Name="133b2116-358b-42fb-8bc8-35009cc5d5af"`) || !strings.Contains(m, `ProcessorArchitecture="x64"`) {
		return nil, errors.New("unexpected package identity")
	}
	for _, pair := range [][2]string{
		{`Version="` + release.Version + `.0"`, fmt.Sprintf(`Version="%s.%d"`, release.Version, b.Revision)},
		{"<DisplayName>App Catalog</DisplayName>", "<DisplayName>" + b.Name + "</DisplayName>"},
		{`DisplayName="App Catalog"`, `DisplayName="` + b.Name + `"`},
		{`Description="App Catalog"`, `Description="` + b.Name + `"`},
	} {
		if strings.Count(m, pair[0]) != 1 {
			return nil, errors.New("unexpected base manifest")
		}
		m = strings.Replace(m, pair[0], pair[1], 1)
	}
	out := map[string][]byte{"AppxManifest.xml": []byte(m)}
	src := image.NewNRGBA(image.Rect(0, 0, side, side))
	copy(src.Pix, b.Pixels)
	for path, size := range logos {
		dst := image.NewNRGBA(image.Rectangle{Max: size})
		x := (size.X - size.Y) / 2
		draw.CatmullRom.Scale(dst, image.Rect(x, 0, x+size.Y, size.Y), src, src.Bounds(), draw.Src, nil)
		var buf bytes.Buffer
		if err := png.Encode(&buf, dst); err != nil {
			return nil, err
		}
		out[path] = buf.Bytes()
	}
	return out, nil
}

type hashes map[string][32]byte

// MakeAppx regenerates the block map and content types. Signing adds the
// signature and may add a code integrity catalog. Never copy these from input.
func footprint(path string) bool {
	switch path {
	case "AppxBlockMap.xml", "[Content_Types].xml", "AppxSignature.p7x", "AppxMetadata/CodeIntegrity.cat":
		return true
	}
	return false
}
func inventory(path, dir string, b *Brand) (hashes, error) {
	z, err := zip.OpenReader(path)
	if err != nil {
		return nil, err
	}
	defer z.Close()
	var changes map[string][]byte
	if b != nil {
		m, err := z.Open("AppxManifest.xml")
		if err != nil {
			return nil, err
		}
		raw, err := io.ReadAll(m)
		m.Close()
		if err != nil {
			return nil, err
		}
		changes, err = b.changes(raw)
		if err != nil {
			return nil, err
		}
	}
	result := hashes{}
	seen := map[string]bool{}
	for _, f := range z.File {
		name := f.Name
		key := strings.ToLower(name)
		if seen[key] || !filepath.IsLocal(name) || strings.ContainsAny(name, "\\:") || filepath.ToSlash(filepath.Clean(name)) != name || !f.Mode().IsRegular() {
			return nil, errors.New("ambiguous package path")
		}
		seen[key] = true
		if footprint(name) {
			continue
		}
		data, ok := changes[name]
		if ok {
			delete(changes, name)
		} else {
			reader, err := f.Open()
			if err != nil {
				return nil, err
			}
			data, err = io.ReadAll(io.LimitReader(reader, 256<<20))
			reader.Close()
			if err != nil || uint64(len(data)) != f.UncompressedSize64 {
				return nil, errors.New("invalid payload")
			}
		}
		result[name] = sha256.Sum256(data)
		if dir != "" {
			target := filepath.Join(dir, name)
			if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
				return nil, err
			}
			if err := os.WriteFile(target, data, 0600); err != nil {
				return nil, err
			}
		}
	}
	if len(changes) != 0 {
		return nil, errors.New("missing branding asset")
	}
	return result, nil
}
func trusted(path string) error {
	pin, err := os.ReadFile("release.json")
	if err != nil || json.Unmarshal(pin, &release) != nil || !versionPattern.MatchString(release.Version) {
		return errors.New("invalid release pin")
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if _, err = io.Copy(h, f); err != nil || fmt.Sprintf("%x", h.Sum(nil)) != release.SHA256 {
		return errors.New("wrong release digest")
	}
	return nil
}
func verify(expected hashes, path string) error {
	actual, err := inventory(path, "", nil)
	if err != nil {
		return err
	}
	if len(actual) != len(expected) {
		return errors.New("changed package file count")
	}
	for k, v := range expected {
		if actual[k] != v {
			return errors.New("unexpected payload change")
		}
	}
	return nil
}
func process(base, out string, b Brand, pack bool) error {
	if err := trusted(base); err != nil {
		return err
	}
	var dir string
	if pack {
		d, err := os.MkdirTemp("", "gorilla-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(d)
		dir = d
	}
	expected, err := inventory(base, dir, &b)
	if err != nil {
		return err
	}
	if pack {
		// Do not forward SDK diagnostics, which may include branding.
		if exec.Command("makeappx.exe", "pack", "/o", "/d", dir, "/p", out).Run() != nil {
			return errors.New("packing failed")
		}
	}
	return verify(expected, out)
}
