package keeper

import (
	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"
	protov2 "google.golang.org/protobuf/proto"
)

// WithAnteHandler supplies narrow admission checks for authenticated account batches.
// [AGORIC]: Configure before keeper copies enter module, IBC, or VM registration.
// This handler must not repeat signatures, sequence updates, or transaction fees.
func (k Keeper) WithAnteHandler(handler sdk.AnteHandler) Keeper {
	k.anteHandler = handler
	return k
}

// [AGORIC]: messageTx exposes this already-authenticated batch without
// impersonating a signed or fee-bearing transaction. V2 views are supplied only
// when a check requests them, using the same codec as account authentication.
type messageTx struct {
	msgs []sdk.Msg
	cdc  codec.Codec
}

func (tx messageTx) GetMsgs() []sdk.Msg { return tx.msgs }
func (tx messageTx) GetMsgsV2() ([]protov2.Message, error) {
	msgs := make([]protov2.Message, len(tx.msgs))
	for index, msg := range tx.msgs {
		_, v2, err := tx.cdc.GetMsgV1Signers(msg)
		if err != nil {
			return nil, err
		}
		msgs[index] = v2
	}
	return msgs, nil
}
