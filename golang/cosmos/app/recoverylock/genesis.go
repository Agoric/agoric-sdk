package recoverylock

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"

	coreaddress "cosmossdk.io/core/address"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

// GenesisKey is the application genesis section for an active recovery lock.
const GenesisKey = "recoverylock"

type genesisState struct {
	Activation activationRecord `json:"activation"`
	Policy     genesisPolicy    `json:"policy"`
}

type genesisPolicy struct {
	Listed   []string `json:"listed"`
	Recovery string   `json:"recovery"`
	Payers   []string `json:"payers"`
}

func convertAddresses[A, B any](input []A, convert func(A) (B, error)) ([]B, error) {
	result := make([]B, len(input))
	for i, addr := range input {
		value, err := convert(addr)
		if err != nil {
			return nil, err
		}
		result[i] = value
	}
	return result, nil
}

// ExportGenesis returns the committed recovery lock while its window is active.
func (l *Lock) ExportGenesis(ctx sdk.Context) (json.RawMessage, error) {
	store := l.activationStore(ctx)
	record, err := readActivation(store)
	if err != nil || record == nil {
		return nil, err
	}
	blockTime := ctx.BlockTime()
	if blockTime.IsZero() && l.lastTime != nil {
		blockTime = l.lastTime()
	}
	if !record.activeAt(ctx.BlockHeight(), blockTime) {
		return nil, nil
	}
	policy, err := readStoredPolicy(store, record.Policy)
	if err != nil {
		return nil, err
	}
	encode := l.policyAddr.BytesToString
	recovery, err := encode(policy.Recovery)
	if err != nil {
		return nil, err
	}
	listed, err := convertAddresses(policy.Listed, encode)
	if err != nil {
		return nil, err
	}
	payers, err := convertAddresses(policy.Payers, encode)
	if err != nil {
		return nil, err
	}
	return json.Marshal(genesisState{
		Activation: *record,
		Policy:     genesisPolicy{Listed: listed, Recovery: recovery, Payers: payers},
	})
}

// ValidateGenesis checks the recovery lock section from an exported genesis.
func ValidateGenesis(data json.RawMessage, codec coreaddress.Codec, modules map[string]bool) error {
	if len(data) == 0 {
		return nil
	}
	_, _, err := decodeGenesis(data, codec, modules)
	return err
}

// PrepareGenesis validates the recovery lock before other modules are initialized.
// The returned function writes the approved state once module initialization succeeds.
func (l *Lock) PrepareGenesis(ctx sdk.Context, data json.RawMessage) (func() error, error) {
	record, body, err := decodeGenesis(data, l.policyAddr, l.modules)
	if err != nil {
		return nil, err
	}
	if record.Height > ctx.BlockHeight() {
		return nil, fmt.Errorf("recovery lock activation height exceeds initial chain height")
	}
	return func() error { return l.writeActivation(ctx, record, body) }, nil
}

func decodeGenesis(data json.RawMessage, codec coreaddress.Codec, modules map[string]bool) (activationRecord, []byte, error) {
	var state genesisState
	if _, err := strictJSON(data); err != nil {
		return state.Activation, nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&state); err != nil {
		return state.Activation, nil, err
	}
	record, policy := state.Activation, state.Policy
	if record.Plan == "" || record.Height <= 0 || record.BlockTime.IsZero() || !record.Expiry.After(record.BlockTime) {
		return record, nil, fmt.Errorf("invalid recovery lock genesis window")
	}
	if len(policy.Listed) == 0 || len(policy.Payers) == 0 {
		return record, nil, fmt.Errorf("invalid recovery lock genesis address counts")
	}
	seen := make(map[string]bool)
	decode := func(text string) ([]byte, error) {
		addr, err := codec.StringToBytes(text)
		if err != nil {
			return nil, fmt.Errorf("invalid recovery lock genesis address %q: %w", text, err)
		}
		key := string(addr)
		if modules[key] || seen[key] {
			return nil, fmt.Errorf("duplicate or module address in recovery lock genesis: %q", text)
		}
		seen[key] = true
		return addr, nil
	}
	recovery, err := decode(policy.Recovery)
	if err != nil {
		return record, nil, err
	}
	listed, err := convertAddresses(policy.Listed, decode)
	if err != nil {
		return record, nil, err
	}
	payers, err := convertAddresses(policy.Payers, decode)
	if err != nil {
		return record, nil, err
	}
	body, err := json.Marshal(storedPolicy{Listed: listed, Recovery: recovery, Payers: payers})
	if err != nil {
		return record, nil, err
	}
	if sha256.Sum256(body) != record.Policy {
		return record, nil, fmt.Errorf("recovery lock genesis policy digest mismatch")
	}
	return record, body, nil
}
