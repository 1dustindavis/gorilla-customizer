package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"image"
	"image/png"
	"io"
	"net/http"
	"os"
	"regexp"
	"time"

	"golang.org/x/image/draw"
)

type Claim struct {
	Brand
	Owner, Proof, Version string
}

func (c Claim) approved(secret string) bool {
	if len(secret) < 32 || !regexp.MustCompile(`^[a-f0-9]{64}$`).MatchString(c.Owner) || !versionPattern.MatchString(c.Version) {
		return false
	}
	h := sha256.New()
	fmt.Fprintf(h, "v1:%s:%s:", c.Owner, c.Name)
	h.Write(c.Pixels)
	mac := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(mac, "%x", h.Sum(nil))
	proof, err := hex.DecodeString(c.Proof)
	return err == nil && hmac.Equal(proof, mac.Sum(nil))
}

// Keep the credential destination in sync with scripts/verify.mjs.
func runnerURL(origin, job, action string) (string, error) {
	const worker = "https://gorilla-customizer.1dustindavis.workers.dev"
	if origin != worker || !regexp.MustCompile(`^[a-f0-9-]{36}$`).MatchString(job) {
		return "", errors.New("invalid runner configuration")
	}
	return worker + "/runner/" + job + "/" + action, nil
}

func rpc(action string, body io.Reader) error {
	endpoint, err := runnerURL(os.Getenv("RUNNER_ORIGIN"), os.Getenv("REQUEST_ID"), action)
	if err != nil {
		return err
	}
	req, err := http.NewRequest("POST", endpoint, body)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "gorilla-customizer/1")
	req.Header.Set("Authorization", "Bearer "+os.Getenv("RUNNER_TOKEN"))
	req.Header.Set("CF-Access-Client-Id", os.Getenv("CF_ACCESS_CLIENT_ID"))
	req.Header.Set("CF-Access-Client-Secret", os.Getenv("CF_ACCESS_CLIENT_SECRET"))
	if file, ok := body.(*os.File); ok {
		info, err := file.Stat()
		if err != nil {
			return err
		}
		req.ContentLength = info.Size()
	}
	client := http.Client{Timeout: 5 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return errors.New("runner request failed")
	}
	if action == "claim" {
		var c Claim
		if json.NewDecoder(io.LimitReader(resp.Body, 600000)).Decode(&c) != nil || !names.MatchString(c.Name) || !c.approved(os.Getenv("APPROVAL_KEY")) {
			return errors.New("unapproved")
		}
		// The validated alphabet excludes command escapes and line breaks.
		if os.Getenv("GITHUB_ACTIONS") == "true" {
			fmt.Println("::add-mask::" + c.Name)
		}
		if err := os.WriteFile("requested-version.txt", []byte(c.Version), 0600); err != nil {
			return err
		}
		raw, err := json.Marshal(c.Brand)
		if err != nil {
			return err
		}
		return os.WriteFile("brand.json", raw, 0600)
	}
	return nil
}
func localIcon(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, 2<<20+1))
	if err != nil || len(raw) > 2<<20 {
		return nil, errors.New("invalid icon size")
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width != cfg.Height || cfg.Width < 256 || cfg.Width > 2048 {
		return nil, errors.New("invalid dimensions")
	}
	src, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	dst := image.NewNRGBA(image.Rect(0, 0, side, side))
	if cfg.Width == side {
		draw.Draw(dst, dst.Bounds(), src, src.Bounds().Min, draw.Src)
	} else {
		draw.CatmullRom.Scale(dst, dst.Bounds(), src, src.Bounds(), draw.Src, nil)
	}
	return dst.Pix, nil
}
func run() error {
	if len(os.Args) < 2 {
		return errors.New("missing command")
	}
	switch os.Args[1] {
	case "claim", "fail", "check":
		return rpc(os.Args[1], nil)
	case "upload":
		f, err := os.Open("output.msix")
		if err != nil {
			return err
		}
		defer f.Close()
		return rpc("upload", f)
	case "customize", "verify":
		flags := flag.NewFlagSet("package", flag.ContinueOnError)
		base := flags.String("base", "input.msix", "pinned release")
		out := flags.String("output", "output.msix", "customized package")
		icon := flags.String("icon", "", "square PNG")
		var b Brand
		flags.StringVar(&b.Name, "name", "", "display name")
		flags.IntVar(&b.Revision, "revision", 0, "MSIX revision")
		if err := flags.Parse(os.Args[2:]); err != nil {
			return err
		}
		if *icon != "" {
			pixels, err := localIcon(*icon)
			if err != nil {
				return err
			}
			b.Pixels = pixels
		} else {
			raw, err := os.ReadFile("brand.json")
			if err != nil {
				return err
			}
			if err = json.Unmarshal(raw, &b); err != nil {
				return err
			}
		}
		return process(*base, *out, b, os.Args[1] == "customize")
	}
	return errors.New("unknown command")
}
func main() {
	if run() != nil {
		fmt.Fprintln(os.Stderr, "Operation failed. Check the release, approval, inputs and signing configuration.")
		os.Exit(1)
	}
}
