package recoverylock

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"fmt"
	"strings"

	coreaddress "cosmossdk.io/core/address"
	"github.com/cosmos/cosmos-sdk/codec/address"
)

const testAddressSuffix = "test"

// PolicyAddressCodec reuses the app account codec in ordinary builds.
func PolicyAddressCodec(accountCodec coreaddress.Codec, accountHRP string) coreaddress.Codec {
	if policyAddressSuffix == "" {
		return accountCodec
	}
	return address.NewBech32Codec(accountHRP + policyAddressSuffix)
}

//go:embed params
var assets embed.FS

type config struct {
	listed   map[string]struct{}
	recovery []byte
	payers   map[string]struct{}
}

func (c *config) isListed(addr []byte) bool {
	_, ok := c.listed[string(addr)]
	return ok
}

func (c *config) isRecovery(addr []byte) bool {
	return bytes.Equal(c.recovery, addr)
}

func (c *config) isFeePayer(addr []byte) bool {
	_, ok := c.payers[string(addr)]
	return ok
}

func buildPolicy(recovery string, payers []string, digest string, count int, ac coreaddress.Codec, listed []byte, modules map[string]bool) (*config, error) {
	if got := fmt.Sprintf("%x", sha256.Sum256(listed)); got != digest {
		return nil, fmt.Errorf("recovery lock list digest mismatch")
	}
	lines := strings.Split(strings.TrimSuffix(string(listed), "\n"), "\n")
	if count <= 0 || len(lines) != count {
		return nil, fmt.Errorf("recovery lock list count mismatch")
	}
	c := &config{
		listed: make(map[string]struct{}, len(lines)),
		payers: make(map[string]struct{}, len(payers)),
	}
	seen := make(map[string]bool, len(lines))
	decode := func(s string) ([]byte, error) {
		raw, err := ac.StringToBytes(s)
		if err != nil {
			return nil, fmt.Errorf("invalid recovery lock address %q: %w", s, err)
		}
		key := string(raw)
		if seen[key] || modules[key] {
			return nil, fmt.Errorf("duplicate or module address in recovery lock: %q", s)
		}
		seen[key] = true
		return raw, nil
	}
	var err error
	if c.recovery, err = decode(recovery); err != nil {
		return nil, err
	}
	for _, s := range payers {
		b, err := decode(s)
		if err != nil {
			return nil, err
		}
		c.payers[string(b)] = struct{}{}
	}
	for _, s := range lines {
		b, err := decode(s)
		if err != nil {
			return nil, err
		}
		c.listed[string(b)] = struct{}{}
	}
	return c, nil
}
