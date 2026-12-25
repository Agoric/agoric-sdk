package recoverylock

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// GenesisKey is the application genesis section for an active recovery lock.
const GenesisKey = "recoverylock"

type genesisState struct {
	Activation activationRecord `json:"activation"`
	Policy     storedPolicy     `json:"policy"`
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
	return json.Marshal(genesisState{Activation: *record, Policy: policy})
}

// InitGenesis restores the exported policy and deadline together.
func (l *Lock) InitGenesis(ctx sdk.Context, data json.RawMessage) error {
	if _, err := strictJSON(data); err != nil {
		return err
	}
	var state genesisState
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&state); err != nil {
		return err
	}
	record, policy := state.Activation, state.Policy
	if record.Plan == "" || record.Height <= 0 || record.Height > ctx.BlockHeight() ||
		record.BlockTime.IsZero() || !record.Expiry.After(record.BlockTime) {
		return fmt.Errorf("invalid recovery lock genesis window")
	}
	if len(policy.Listed) == 0 || len(policy.Payers) < 1 || len(policy.Payers) > 16 {
		return fmt.Errorf("invalid recovery lock genesis address counts")
	}
	seen := make(map[string]bool)
	for _, addr := range slices.Concat([][]byte{policy.Recovery}, policy.Payers, policy.Listed) {
		key := string(addr)
		if len(addr) != 20 || l.modules[key] || seen[key] {
			return fmt.Errorf("invalid, duplicate or module address in recovery lock genesis")
		}
		seen[key] = true
	}
	body, err := json.Marshal(policy)
	if err != nil {
		return err
	}
	if sha256.Sum256(body) != record.Policy {
		return fmt.Errorf("recovery lock genesis policy digest mismatch")
	}
	return l.writeActivation(ctx, record, body)
}
