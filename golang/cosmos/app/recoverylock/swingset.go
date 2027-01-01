package recoverylock

import (
	"encoding/json"
	"fmt"

	sdkmath "cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"
	sdk "github.com/cosmos/cosmos-sdk/types"

	agorictypes "github.com/Agoric/agoric-sdk/golang/cosmos/types"
	swingsettypes "github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
	vstoragekeeper "github.com/Agoric/agoric-sdk/golang/cosmos/x/vstorage/keeper"
)

// BundleReader resolves the submitter of an in-progress bundle installation.
type BundleReader interface {
	GetPendingBundleInstall(sdk.Context, uint64) *swingsettypes.MsgInstallBundle
}

func (l *Lock) checkBundle(ctx sdk.Context, policy *config, msg *swingsettypes.MsgSendChunk) error {
	// Meter the policy lookup separately so the upload's gas follows the
	// work performed by the message server.
	policyCtx := ctx.WithGasMeter(storetypes.NewInfiniteGasMeter())
	pending := l.bundles.GetPendingBundleInstall(policyCtx, msg.ChunkedArtifactId)
	if pending != nil && policy.isListed(pending.Submitter) {
		return locked("bundle installation by a listed account is restricted")
	}
	return nil
}

// PruneInboundQueue screens pending SwingSet actions while the lock is active.
// Unlisted actions and bridge payouts retain their relative order.
func (l *Lock) PruneInboundQueue(ctx sdk.Context, storage vstoragekeeper.Keeper, queues ...string) (err error) {
	policy := l.activeConfig(ctx)
	if policy == nil {
		return nil
	}
	// Commit both queue updates only after all pending entries are checked.
	cache, save := ctx.CacheContext()
	defer func() {
		if value := recover(); value != nil {
			err = fmt.Errorf("recovery lock queue storage: %v", value)
		}
	}()
	for _, queue := range queues {
		if err := l.pruneQueue(cache, policy, storage, queue); err != nil {
			return err
		}
	}
	save()
	return nil
}

func (l *Lock) pruneQueue(ctx sdk.Context, policy *config, storage vstoragekeeper.Keeper, queue string) error {
	head, err := storage.GetIntValue(ctx, queue+".head")
	if err != nil {
		return err
	}
	tail, err := storage.GetIntValue(ctx, queue+".tail")
	if err != nil {
		return err
	}
	write := head
	step := sdkmath.OneInt()
	for read := head; read.LT(tail); read = read.Add(step) {
		readPath := queue + "." + read.String()
		record := storage.GetEntry(ctx, readPath).StringValue()
		drop, err := l.restrictedAction(policy, record)
		if err != nil {
			return fmt.Errorf("recovery lock queue entry %s: %s", readPath, err)
		}
		if drop {
			continue
		}
		if write.LT(read) {
			storage.SetStorage(ctx, agorictypes.NewKVEntry(queue+"."+write.String(), record))
		}
		write = write.Add(step)
	}
	if write.Equal(tail) {
		return nil
	}
	for index := write; index.LT(tail); index = index.Add(step) {
		storage.SetStorage(ctx, agorictypes.NewKVEntryWithNoValue(queue+"."+index.String()))
	}
	storage.SetStorage(ctx, agorictypes.NewKVEntry(queue+".tail", write.String()))
	return nil
}

func (l *Lock) restrictedAction(policy *config, record string) (bool, error) {
	var queued struct {
		Action struct {
			Type      string `json:"type"`
			Owner     string `json:"owner"`
			Peer      string `json:"peer"`
			Submitter string `json:"submitter"`
		} `json:"action"`
	}
	if err := json.Unmarshal([]byte(record), &queued); err != nil {
		return false, err
	}
	var actor string
	switch queued.Action.Type {
	case "WALLET_ACTION", "WALLET_SPEND_ACTION":
		actor = queued.Action.Owner
	case "DELIVER_INBOUND":
		actor = queued.Action.Peer
	case "PLEASE_PROVISION", "INSTALL_BUNDLE":
		actor = queued.Action.Submitter
	default:
		return false, nil
	}
	addr, err := l.addr.StringToBytes(actor)
	if err != nil {
		return false, err
	}
	return policy.isListed(addr), nil
}
