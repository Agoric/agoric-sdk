package recoverylock

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/json"
	"fmt"
	"strings"

	"cosmossdk.io/log"
	"github.com/cosmos/cosmos-sdk/codec/address"
)

const (
	accountPrefix    = "agoric"
	mainnetChainID   = "agoric-3"
	placeholder      = "SET_BEFORE_TAG"
	unbondingSeconds = 21 * 24 * 3600
	expiryMargin     = 7 * 24 * 3600
)

//go:embed params
var assets embed.FS

var (
	listedFile, _ = assets.ReadFile("params/web3auth.txt")
	paramsFile, _ = assets.ReadFile("params/legacy.json")
)

type placeholderFieldError string

func (field placeholderFieldError) Error() string {
	return fmt.Sprintf("recovery lock field %q is %s", string(field), placeholder)
}

type params struct {
	RecoveryAddress        string   `json:"recovery_address"`
	FeePayers              []string `json:"fee_payers"`
	ActivationHeight       int64    `json:"activation_height"`
	ActivationTimeEstimate int64    `json:"activation_time_estimate"`
	EstimateRefHeight      int64    `json:"estimate_ref_height"`
	EstimateRefTime        int64    `json:"estimate_ref_time"`
	ExpiryTime             int64    `json:"expiry_time"`
	UnbondingSeconds       int64    `json:"unbonding_seconds"`
	ListSHA256             string   `json:"list_sha256"`
	ListCount              int      `json:"list_count"`
	TestValues             bool     `json:"test_values"`
}

var paramKeys = []string{
	"activation_height", "activation_time_estimate", "estimate_ref_height",
	"estimate_ref_time", "expiry_time", "fee_payers", "list_count",
	"list_sha256", "recovery_address", "test_values", "unbonding_seconds",
}

type config struct {
	listed   map[string]struct{}
	recovery []byte
	payers   map[string]struct{}
	height   int64
	expiry   int64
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

func configForChain(chainID string, manifest, listed []byte, modules map[string]bool) (*config, error) {
	p, err := decodeParams(manifest)
	if _, unset := err.(placeholderFieldError); chainID != mainnetChainID && unset {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if p.TestValues {
		if chainID == mainnetChainID {
			return nil, fmt.Errorf("mainnet requires production recovery lock values")
		}
		if !testBuild {
			return nil, fmt.Errorf("test values require the recoverylock_test tag")
		}
	}
	cfg, err := buildConfig(p, listed, modules)
	if err != nil || (chainID != mainnetChainID && !p.TestValues) {
		return nil, err
	}
	return cfg, nil
}

func decodeParams(manifest []byte) (params, error) {
	var p params
	value, err := strictJSON(manifest)
	if err != nil {
		return p, err
	}
	obj, ok := value.(map[string]any)
	if !ok || len(obj) != len(paramKeys) {
		return p, fmt.Errorf("invalid recovery lock manifest fields")
	}
	for _, k := range paramKeys {
		v, exists := obj[k]
		if !exists || v == nil {
			return p, fmt.Errorf("missing recovery lock field %q", k)
		}
		if s, ok := v.(string); ok && s == placeholder {
			return p, placeholderFieldError(k)
		}
	}
	err = json.Unmarshal(manifest, &p)
	return p, err
}

func buildConfig(p params, listed []byte, modules map[string]bool) (*config, error) {
	if p.TestValues {
		if p.ActivationHeight <= 0 || p.ExpiryTime <= 0 {
			return nil, fmt.Errorf("invalid recovery lock window")
		}
		if len(p.FeePayers) == 0 || len(p.FeePayers) > 16 {
			return nil, fmt.Errorf("recovery lock needs 1 to 16 test fee payers")
		}
	} else if err := validateProductionParams(p); err != nil {
		return nil, err
	}
	cfg, err := buildPolicy(p.RecoveryAddress, p.FeePayers, p.ListSHA256, p.ListCount, p.TestValues, listed, modules)
	if err != nil {
		return nil, err
	}
	cfg.height, cfg.expiry = p.ActivationHeight, p.ExpiryTime
	return cfg, nil
}

func buildPolicy(recovery string, payers []string, digest string, count int, isTest bool, listed []byte, modules map[string]bool) (*config, error) {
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
	ac := address.NewBech32Codec(accountPrefix)
	decode := func(s string) ([]byte, error) {
		raw, err := ac.StringToBytes(s)
		if err != nil || len(raw) != 20 {
			return nil, fmt.Errorf("invalid recovery lock address %q", s)
		}
		key := string(raw)
		if seen[key] || modules[key] || (!isTest && knownTestAddress(s, raw)) {
			return nil, fmt.Errorf("duplicate, module or test address in recovery lock: %q", s)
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

func validateProductionParams(p params) error {
	if p.EstimateRefHeight <= 0 || p.ActivationHeight <= p.EstimateRefHeight ||
		p.EstimateRefTime <= 0 || p.ActivationTimeEstimate <= p.EstimateRefTime ||
		p.ExpiryTime <= p.ActivationTimeEstimate || p.UnbondingSeconds < unbondingSeconds {
		return fmt.Errorf("invalid recovery lock window")
	}
	dh, dt := p.ActivationHeight-p.EstimateRefHeight, p.ActivationTimeEstimate-p.EstimateRefTime
	const (
		limit             = int64(1) << 40
		minMillisPerBlock = 2000
		maxMillisPerBlock = 12000
	)
	if dh >= limit || dt >= limit || dt*1000 < minMillisPerBlock*dh || dt*1000 > maxMillisPerBlock*dh {
		return fmt.Errorf("invalid recovery lock reference interval")
	}
	if duration := p.ExpiryTime - p.ActivationTimeEstimate; (duration-expiryMargin)/2 < p.UnbondingSeconds {
		return fmt.Errorf("invalid recovery lock expiry interval")
	}
	if len(p.FeePayers) != 2 {
		return fmt.Errorf("recovery lock needs two fee payers")
	}
	return nil
}

// knownTestAddress identifies synthetic repeated-byte fixtures and public test wallets.
func knownTestAddress(s string, raw []byte) bool {
	if bytes.Equal(raw, bytes.Repeat(raw[:1], len(raw))) {
		return true
	}
	_, known := knownTestWallets[strings.ToLower(s)]
	return known
}

var knownTestWallets = map[string]struct{}{
	"agoric1mjnrjnc2pekty6zga7lvvsu45r90n9w25d2zwr": {},
	"agoric1n40n64m9t2q7jzyl4gfq82pk4p857c2pyccymv": {},
	"agoric1f99easx8fkwyj4jhu56merk7c0cqv4g8cmmqdv": {},
	"agoric14a2cwlzs3xhkaysy6j98yp2c6fgnr8wxwtd4vy": {},
	"agoric19pl7sv85wc6hhrn9rtgu3p96yczdwft5yhn757": {},
	"agoric1j03vl40hflp3vqnww596qt0vxp9arzzwh9s67u": {},
	"agoric1ksdgkxhjctrgxrz6lw232f92fq7sr3hp97heus": {},
	"agoric1p8v4sd70qvvg737wthgeuafc7hh20uf5738fx2": {},
	"agoric1udx7a8ujgc6h95qt9cpxdrcu4t5nkz8svuz065": {},
}

func mustConfig(chainID string, modules map[string]bool, logger log.Logger) *config {
	cfg, err := configForChain(chainID, paramsFile, listedFile, modules)
	if _, unset := err.(placeholderFieldError); unset {
		// Fresh deployments have no previously configured window to migrate.
		err = nil
	}
	if err != nil {
		panic(fmt.Sprintf("recovery lock config for chain %q: %v", chainID, err))
	}
	if cfg == nil {
		logger.Info("no legacy recovery lock window configured", "chain_id", chainID)
	} else {
		mode := "production"
		if chainID != mainnetChainID {
			mode = "test"
		}
		logger.Info("recovery lock configured", "mode", mode, "activation_height", cfg.height, "expiry_time", cfg.expiry,
			"list_count", len(cfg.listed), "list_sha256", fmt.Sprintf("%x", sha256.Sum256(listedFile)),
			"params_sha256", fmt.Sprintf("%x", sha256.Sum256(paramsFile)))
	}
	return cfg
}
