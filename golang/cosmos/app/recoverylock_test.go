//go:build recoverylock_test

package gaia

import (
	"context"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	msgv1 "cosmossdk.io/api/cosmos/msg/v1"
	"cosmossdk.io/log"
	sdkmath "cosmossdk.io/math"
	"cosmossdk.io/x/feegrant"
	tmproto "github.com/cometbft/cometbft/proto/tendermint/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/cosmos/cosmos-sdk/baseapp"
	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/client/flags"
	clienttx "github.com/cosmos/cosmos-sdk/client/tx"
	"github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/cosmos-sdk/crypto/keys/ed25519"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	"github.com/cosmos/cosmos-sdk/runtime"
	simtestutil "github.com/cosmos/cosmos-sdk/testutil/sims"
	sdk "github.com/cosmos/cosmos-sdk/types"
	sdksigning "github.com/cosmos/cosmos-sdk/types/tx/signing"
	authsigning "github.com/cosmos/cosmos-sdk/x/auth/signing"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	vestingtypes "github.com/cosmos/cosmos-sdk/x/auth/vesting/types"
	"github.com/cosmos/cosmos-sdk/x/authz"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	distrtypes "github.com/cosmos/cosmos-sdk/x/distribution/types"
	minttypes "github.com/cosmos/cosmos-sdk/x/mint/types"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"
	gogoproto "github.com/cosmos/gogoproto/proto"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/dynamicpb"

	"github.com/Agoric/agoric-sdk/golang/cosmos/app/recoverylock"
	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
	swingsetkeeper "github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/keeper"
	swingsettypes "github.com/Agoric/agoric-sdk/golang/cosmos/x/swingset/types"
	"github.com/Agoric/agoric-sdk/golang/cosmos/x/vbank"
	vstoragetesting "github.com/Agoric/agoric-sdk/golang/cosmos/x/vstorage/testing"
	vstoragetypes "github.com/Agoric/agoric-sdk/golang/cosmos/x/vstorage/types"
)

const recoveryTestChain = "recoverylock-tests"

type recoverySigner struct {
	key  *secp256k1.PrivKey
	addr sdk.AccAddress
}

type recoveryFixture struct {
	app                                    *GaiaApp
	ctx                                    sdk.Context
	listed, payer, payer2, recovery, other recoverySigner
}

func recoveryCoins(amount int64) sdk.Coins { return sdk.NewCoins(sdk.NewInt64Coin("ubld", amount)) }

func openRecoveryApp(t *testing.T, db dbm.DB, chainID string) *GaiaApp {
	t.Helper()
	controller := func(_ context.Context, _ bool, _ string) (string, error) {
		return "", fmt.Errorf("unexpected SwingSet controller call")
	}
	return NewAgoricApp(controller, vm.NewAgdServer(), log.NewNopLogger(), db, nil, true,
		simtestutil.AppOptionsMap{flags.FlagHome: t.TempDir()}, baseapp.SetChainID(chainID))
}

func newRecoveryFixture(t *testing.T, active bool) recoveryFixture {
	t.Helper()
	db := dbm.NewMemDB()
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	app := openRecoveryApp(t, db, recoveryTestChain)
	ctx := app.NewUncachedContext(false, tmproto.Header{ChainID: recoveryTestChain, Height: 10, Time: time.Unix(100, 0)})
	require.NoError(t, app.AccountKeeper.Params.Set(ctx, authtypes.DefaultParams()))
	require.NoError(t, app.BankKeeper.SetParams(ctx, banktypes.DefaultParams()))
	require.NoError(t, app.DistrKeeper.Params.Set(ctx, distrtypes.DefaultParams()))
	require.NoError(t, app.DistrKeeper.FeePool.Set(ctx, distrtypes.InitialFeePool()))
	stakingParams := stakingtypes.DefaultParams()
	stakingParams.BondDenom = "ubld"
	require.NoError(t, app.StakingKeeper.SetParams(ctx, stakingParams))
	fund := func() recoverySigner {
		key := secp256k1.GenPrivKey()
		addr := sdk.AccAddress(key.PubKey().Address())
		app.AccountKeeper.SetAccount(ctx, app.AccountKeeper.NewAccountWithAddress(ctx, addr))
		require.NoError(t, app.BankKeeper.MintCoins(ctx, minttypes.ModuleName, recoveryCoins(10000)))
		require.NoError(t, app.BankKeeper.SendCoinsFromModuleToAccount(ctx, minttypes.ModuleName, addr, recoveryCoins(10000)))
		return recoverySigner{key: key, addr: addr}
	}
	f := recoveryFixture{app: app, ctx: ctx, listed: fund(), payer: fund(), payer2: fund(), recovery: fund(), other: fund()}
	if active {
		app.recoveryLock.SetTestConfig(10, 200, f.recovery.addr, []sdk.AccAddress{f.listed.addr}, []sdk.AccAddress{f.payer.addr, f.payer2.addr})
	}
	return f
}

func (f recoveryFixture) signed(t *testing.T, msgs []sdk.Msg, explicitPayer, granter sdk.AccAddress, fee sdk.Coins, keys ...recoverySigner) sdk.Tx {
	t.Helper()
	b := f.app.GetTxConfig().NewTxBuilder()
	require.NoError(t, b.SetMsgs(msgs...))
	b.SetGasLimit(600000)
	b.SetFeeAmount(fee)
	if explicitPayer != nil {
		b.SetFeePayer(explicitPayer)
	}
	if granter != nil {
		b.SetFeeGranter(granter)
	}
	return f.sign(t, b, keys...)
}

func (f recoveryFixture) sign(t *testing.T, b client.TxBuilder, keys ...recoverySigner) sdk.Tx {
	t.Helper()
	config := f.app.GetTxConfig()
	sigs := make([]sdksigning.SignatureV2, len(keys))
	for i, k := range keys {
		a := f.app.AccountKeeper.GetAccount(f.ctx, k.addr)
		sigs[i] = sdksigning.SignatureV2{PubKey: k.key.PubKey(), Sequence: a.GetSequence(),
			Data: &sdksigning.SingleSignatureData{SignMode: sdksigning.SignMode_SIGN_MODE_DIRECT}}
	}
	require.NoError(t, b.SetSignatures(sigs...))
	for i, k := range keys {
		a := f.app.AccountKeeper.GetAccount(f.ctx, k.addr)
		data := authsigning.SignerData{Address: k.addr.String(), ChainID: recoveryTestChain,
			AccountNumber: a.GetAccountNumber(), Sequence: a.GetSequence(), PubKey: k.key.PubKey()}
		sig, err := clienttx.SignWithPrivKey(f.ctx, sdksigning.SignMode_SIGN_MODE_DIRECT, data, b, k.key, config, a.GetSequence())
		require.NoError(t, err)
		sigs[i] = sig
	}
	require.NoError(t, b.SetSignatures(sigs...))
	return b.GetTx()
}

func (f recoveryFixture) execute(t *testing.T, tx sdk.Tx, beforeMessages func(sdk.Context)) error {
	t.Helper()
	encoded, err := f.app.GetTxConfig().TxEncoder()(tx)
	require.NoError(t, err)
	decoded, err := f.app.GetTxConfig().TxDecoder()(encoded)
	require.NoError(t, err)
	anteCtx, saveAnte := f.ctx.CacheContext()
	checked, err := f.app.AnteHandler()(anteCtx.WithTxBytes(encoded), decoded, false)
	if err != nil {
		return err
	}
	saveAnte()
	msgCtx, saveMessages := f.ctx.CacheContext()
	msgCtx = checked.WithMultiStore(msgCtx.MultiStore()).WithEventManager(msgCtx.EventManager())
	if beforeMessages != nil {
		beforeMessages(msgCtx)
	}
	for _, msg := range decoded.GetMsgs() {
		handler := f.app.MsgServiceRouter().Handler(msg)
		require.NotNil(t, handler, sdk.MsgTypeURL(msg))
		if _, err := handler(msgCtx, msg); err != nil {
			return err
		}
	}
	saveMessages()
	return nil
}

func (f recoveryFixture) balance(addr sdk.AccAddress) int64 {
	return f.app.BankKeeper.GetBalance(f.ctx, addr, "ubld").Amount.Int64()
}

func (f recoveryFixture) send(to sdk.AccAddress) *banktypes.MsgSend {
	return banktypes.NewMsgSend(f.listed.addr, to, recoveryCoins(10))
}

func TestRecoveryLockSignedRecoveryBankAndFeePayer(t *testing.T) {
	f := newRecoveryFixture(t, true)
	for _, payer := range []recoverySigner{f.payer, f.payer2} {
		tx := f.signed(t, []sdk.Msg{f.send(f.recovery.addr)}, payer.addr, nil, recoveryCoins(1), f.listed, payer)
		require.NoError(t, f.execute(t, tx, nil))
		require.EqualValues(t, 9999, f.balance(payer.addr))
	}
	multi := &banktypes.MsgMultiSend{
		Inputs:  []banktypes.Input{banktypes.NewInput(f.listed.addr, recoveryCoins(10))},
		Outputs: []banktypes.Output{banktypes.NewOutput(f.recovery.addr, recoveryCoins(10))},
	}
	tx := f.signed(t, []sdk.Msg{multi}, f.payer.addr, nil, recoveryCoins(1), f.listed, f.payer)
	require.NoError(t, f.execute(t, tx, nil))
	require.EqualValues(t, 9970, f.balance(f.listed.addr))
	require.EqualValues(t, 10030, f.balance(f.recovery.addr))
	multi.Outputs[0] = banktypes.NewOutput(f.other.addr, recoveryCoins(10))
	tx = f.signed(t, []sdk.Msg{multi}, f.payer.addr, nil, recoveryCoins(1), f.listed, f.payer)
	require.ErrorIs(t, f.execute(t, tx, nil), recoverylock.ErrLocked)

	for _, tt := range []struct {
		name           string
		payer, granter sdk.AccAddress
		fee            sdk.Coins
		msg            sdk.Msg
		keys           []recoverySigner
		lockError      bool
	}{
		{"wrong destination", f.payer.addr, nil, recoveryCoins(1), f.send(f.other.addr), []recoverySigner{f.listed, f.payer}, true},
		{"implicit payer", nil, nil, recoveryCoins(1), f.send(f.recovery.addr), []recoverySigner{f.listed}, true},
		{"unapproved payer", f.other.addr, nil, recoveryCoins(1), f.send(f.recovery.addr), []recoverySigner{f.listed, f.other}, true},
		{"missing payer signature", f.payer.addr, nil, recoveryCoins(1), f.send(f.recovery.addr), []recoverySigner{f.listed}, false},
		{"fee grant", f.payer.addr, f.other.addr, recoveryCoins(1), f.send(f.recovery.addr), []recoverySigner{f.listed, f.payer}, true},
		{"zero fee", f.payer.addr, nil, nil, f.send(f.recovery.addr), []recoverySigner{f.listed, f.payer}, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			payerBefore := f.balance(f.payer.addr)
			tx := f.signed(t, []sdk.Msg{tt.msg}, tt.payer, tt.granter, tt.fee, tt.keys...)
			err := f.execute(t, tx, nil)
			require.Error(t, err)
			if tt.lockError {
				require.ErrorIs(t, err, recoverylock.ErrLocked)
			}
			require.EqualValues(t, 9970, f.balance(f.listed.addr))
			require.Equal(t, payerBefore, f.balance(f.payer.addr))
		})
	}
}

func TestRecoveryLockSignedRecoveryFeesInAcceptedDenominations(t *testing.T) {
	f := newRecoveryFixture(t, true)
	otherFee := sdk.NewInt64Coin("uist", 1)
	funding := sdk.NewCoins(sdk.NewInt64Coin("uist", 2))
	require.NoError(t, f.app.BankKeeper.MintCoins(f.ctx, minttypes.ModuleName, funding))
	require.NoError(t, f.app.BankKeeper.SendCoinsFromModuleToAccount(f.ctx, minttypes.ModuleName, f.payer.addr, funding))

	for i, fee := range []sdk.Coins{sdk.NewCoins(otherFee), recoveryCoins(1).Add(otherFee)} {
		tx := f.signed(t, []sdk.Msg{f.send(f.recovery.addr)}, f.payer.addr, nil, fee, f.listed, f.payer)
		require.NoError(t, f.execute(t, tx, nil), "fee %s", fee)
		require.EqualValues(t, 1-i, f.app.BankKeeper.GetBalance(f.ctx, f.payer.addr, otherFee.Denom).Amount.Int64())
		require.EqualValues(t, 10000-10*(i+1), f.balance(f.listed.addr))
	}
	require.EqualValues(t, 9999, f.balance(f.payer.addr))
}

func TestRecoveryLockSignedRestrictedSwingSetAndSDKMessages(t *testing.T) {
	f := newRecoveryFixture(t, true)
	listed := f.listed.addr
	val := sdk.ValAddress(f.other.addr)
	msgs := []sdk.Msg{
		swingsettypes.NewMsgWalletAction(listed, "{}"),
		swingsettypes.NewMsgWalletSpendAction(listed, "{}"),
		swingsettypes.NewMsgDeliverInbound(&swingsettypes.Messages{Messages: []string{"queued"}, Nums: []uint64{1}}, listed),
		swingsettypes.NewMsgProvision("fixture", f.other.addr, nil, listed),
		swingsettypes.NewMsgInstallBundle("{}", listed),
		swingsettypes.NewMsgSendChunk(1, listed, 0, []byte("chunk")),
		&swingsettypes.MsgCoreEval{Authority: listed.String(), JsonPermits: "{}", JsCode: "1"},
		&stakingtypes.MsgDelegate{DelegatorAddress: listed.String(), ValidatorAddress: val.String(), Amount: recoveryCoins(1)[0]},
		&stakingtypes.MsgBeginRedelegate{DelegatorAddress: listed.String(), ValidatorSrcAddress: val.String(),
			ValidatorDstAddress: sdk.ValAddress(f.payer.addr).String(), Amount: recoveryCoins(1)[0]},
		&stakingtypes.MsgCancelUnbondingDelegation{DelegatorAddress: listed.String(), ValidatorAddress: val.String(),
			Amount: recoveryCoins(1)[0], CreationHeight: 1},
		&ibctransfertypes.MsgTransfer{Sender: listed.String(), Receiver: f.other.addr.String(), SourcePort: "transfer",
			SourceChannel: "channel-0", Token: recoveryCoins(1)[0], TimeoutTimestamp: 1000000000000},
	}
	for _, msg := range msgs {
		t.Run(sdk.MsgTypeURL(msg), func(t *testing.T) {
			require.NotNil(t, f.app.MsgServiceRouter().Handler(msg))
			tx := f.signed(t, []sdk.Msg{msg}, f.payer.addr, nil, recoveryCoins(1), f.listed, f.payer)
			require.ErrorIs(t, f.execute(t, tx, nil), recoverylock.ErrLocked)
			require.EqualValues(t, 10000, f.balance(listed))
			require.EqualValues(t, 10000, f.balance(f.payer.addr))
		})
	}
}

func TestRecoveryLockSignedNestedAndFeeGrant(t *testing.T) {
	f := newRecoveryFixture(t, true)
	inner := authz.NewMsgExec(f.other.addr, []sdk.Msg{f.send(f.recovery.addr)})
	outer := authz.NewMsgExec(f.other.addr, []sdk.Msg{&inner})
	for _, msg := range []sdk.Msg{&inner, &outer} {
		tx := f.signed(t, []sdk.Msg{msg}, nil, nil, recoveryCoins(1), f.other)
		require.ErrorIs(t, f.execute(t, tx, nil), recoverylock.ErrLocked)
	}
	require.NoError(t, f.app.FeeGrantKeeper.GrantAllowance(f.ctx, f.listed.addr, f.other.addr, &feegrant.BasicAllowance{
		SpendLimit: recoveryCoins(100),
	}))
	msg := banktypes.NewMsgSend(f.other.addr, f.recovery.addr, recoveryCoins(10))
	tx := f.signed(t, []sdk.Msg{msg}, nil, f.listed.addr, recoveryCoins(1), f.other)
	require.ErrorIs(t, f.execute(t, tx, nil), recoverylock.ErrLocked)
	require.EqualValues(t, 10000, f.balance(f.listed.addr))
	require.EqualValues(t, 10000, f.balance(f.other.addr))

	tx = f.signed(t, []sdk.Msg{msg}, f.listed.addr, nil, recoveryCoins(1), f.other, f.listed)
	require.ErrorIs(t, f.execute(t, tx, nil), recoverylock.ErrLocked)
	clawback := &vestingtypes.MsgClawback{FunderAddress: f.other.addr.String(), Address: f.listed.addr.String()}
	tx = f.signed(t, []sdk.Msg{clawback}, nil, nil, recoveryCoins(1), f.other)
	require.ErrorIs(t, f.execute(t, tx, nil), recoverylock.ErrLocked)
	require.EqualValues(t, 10000, f.balance(f.listed.addr))
}

func TestRecoveryLockSignedRecoveryAuthzRevoke(t *testing.T) {
	f := newRecoveryFixture(t, true)
	authorization := authz.NewGenericAuthorization(sdk.MsgTypeURL(&stakingtypes.MsgDelegate{}))
	require.NoError(t, f.app.AuthzKeeper.SaveGrant(f.ctx, f.other.addr, f.recovery.addr, authorization, nil))
	require.NoError(t, f.app.FeeGrantKeeper.GrantAllowance(f.ctx, f.other.addr, f.payer.addr,
		&feegrant.BasicAllowance{SpendLimit: recoveryCoins(10)}))

	revoke := &authz.MsgRevoke{
		Granter: f.listed.addr.String(), Grantee: f.other.addr.String(), MsgTypeUrl: authorization.MsgTypeURL(),
	}
	foreignRevoke := &authz.MsgRevoke{
		Granter: f.recovery.addr.String(), Grantee: revoke.Grantee, MsgTypeUrl: revoke.MsgTypeUrl,
	}
	require.NoError(t, f.app.AuthzKeeper.SaveGrant(f.ctx, f.other.addr, f.listed.addr,
		authz.NewGenericAuthorization(sdk.MsgTypeURL(revoke)), nil))
	nested := authz.NewMsgExec(f.other.addr, []sdk.Msg{revoke})
	fee := recoveryCoins(1)

	for _, tt := range []struct {
		name           string
		msg            sdk.Msg
		payer, granter sdk.AccAddress
		fee            sdk.Coins
		signers        []recoverySigner
		wantLockError  bool
	}{
		{"implicit payer", revoke, nil, nil, fee, []recoverySigner{f.listed}, true},
		{"unconfigured payer", revoke, f.other.addr, nil, fee, []recoverySigner{f.listed, f.other}, true},
		{"missing payer signature", revoke, f.payer.addr, nil, fee, []recoverySigner{f.listed}, false},
		{"fee granter", revoke, f.payer.addr, f.other.addr, fee, []recoverySigner{f.listed, f.payer}, true},
		{"zero fee", revoke, f.payer.addr, nil, nil, []recoverySigner{f.listed, f.payer}, true},
		{"nested revoke", &nested, f.payer.addr, nil, fee, []recoverySigner{f.other, f.payer}, true},
		{"another granter's grant", foreignRevoke, f.payer.addr, nil, fee, []recoverySigner{f.listed, f.payer}, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			require.NoError(t, f.app.AuthzKeeper.SaveGrant(f.ctx, f.other.addr, f.listed.addr, authorization, nil))
			payerBefore := f.balance(f.payer.addr)
			tx := f.signed(t, []sdk.Msg{tt.msg}, tt.payer, tt.granter, tt.fee, tt.signers...)
			err := f.execute(t, tx, nil)
			require.Error(t, err)
			if tt.wantLockError {
				require.ErrorIs(t, err, recoverylock.ErrLocked)
			}
			stored, _ := f.app.AuthzKeeper.GetAuthorization(f.ctx, f.other.addr, f.listed.addr, revoke.MsgTypeUrl)
			require.Equal(t, authorization, stored)
			stored, _ = f.app.AuthzKeeper.GetAuthorization(f.ctx, f.other.addr, f.recovery.addr, revoke.MsgTypeUrl)
			require.Equal(t, authorization, stored)
			require.EqualValues(t, 10000, f.balance(f.listed.addr))
			require.EqualValues(t, 10000, f.balance(f.other.addr))
			require.Equal(t, payerBefore, f.balance(f.payer.addr))

			tx = f.signed(t, []sdk.Msg{revoke}, f.payer.addr, nil, fee, f.listed, f.payer)
			require.NoError(t, f.execute(t, tx, nil))
			stored, _ = f.app.AuthzKeeper.GetAuthorization(f.ctx, f.other.addr, f.listed.addr, revoke.MsgTypeUrl)
			require.Nil(t, stored)
			require.EqualValues(t, 10000, f.balance(f.listed.addr))
			require.Equal(t, payerBefore-1, f.balance(f.payer.addr))
		})
	}
}

func TestRecoveryLockInternalAuthzDispatch(t *testing.T) {
	f := newRecoveryFixture(t, true)
	msg := swingsettypes.NewMsgWalletAction(f.listed.addr, "{}")
	require.NoError(t, f.app.AuthzKeeper.SaveGrant(f.ctx, f.other.addr, f.listed.addr,
		authz.NewGenericAuthorization(sdk.MsgTypeURL(msg)), nil))
	_, err := f.app.AuthzKeeper.DispatchActions(f.ctx, f.other.addr, []sdk.Msg{msg})
	require.ErrorIs(t, err, recoverylock.ErrLocked)
	_, err = f.app.AuthzKeeper.DispatchActions(f.ctx.WithBlockHeight(9), f.other.addr, []sdk.Msg{msg})
	require.NoError(t, err)
	queue := swingsetkeeper.StoragePathActionQueue
	records, err := vstoragetesting.GetQueueItems(f.ctx, f.app.VstorageKeeper, queue)
	require.NoError(t, err)
	require.Len(t, records, 2)
	require.NoError(t, f.app.recoveryLock.PruneInboundQueue(f.ctx, f.app.VstorageKeeper, queue))
	records, err = vstoragetesting.GetQueueItems(f.ctx, f.app.VstorageKeeper, queue)
	require.NoError(t, err)
	require.Empty(t, records)
}

func TestRecoveryLockSignedWithdrawAddressAndExecutionCheck(t *testing.T) {
	f := newRecoveryFixture(t, true)
	set := func(to sdk.AccAddress) *distrtypes.MsgSetWithdrawAddress {
		return &distrtypes.MsgSetWithdrawAddress{DelegatorAddress: f.listed.addr.String(), WithdrawAddress: to.String()}
	}
	signed := func(msgs ...sdk.Msg) sdk.Tx {
		return f.signed(t, msgs, f.payer.addr, nil, recoveryCoins(1), f.listed, f.payer)
	}
	require.ErrorIs(t, f.execute(t, signed(set(f.other.addr)), nil), recoverylock.ErrLocked)
	require.ErrorIs(t, f.execute(t, signed(set(f.listed.addr), f.send(f.recovery.addr)), nil), recoverylock.ErrLocked)
	require.NoError(t, f.execute(t, signed(set(f.recovery.addr)), nil))
	require.NoError(t, f.execute(t, signed(set(f.listed.addr)), nil))

	val := sdk.ValAddress(f.other.addr).String()
	for _, msg := range []sdk.Msg{
		&stakingtypes.MsgUndelegate{DelegatorAddress: f.listed.addr.String(), ValidatorAddress: val, Amount: recoveryCoins(1)[0]},
		&distrtypes.MsgWithdrawDelegatorReward{DelegatorAddress: f.listed.addr.String(), ValidatorAddress: val},
	} {
		t.Run(sdk.MsgTypeURL(msg), func(t *testing.T) {
			require.ErrorIs(t, f.execute(t, signed(msg), func(ctx sdk.Context) {
				require.NoError(t, f.app.DistrKeeper.SetDelegatorWithdrawAddr(ctx, f.listed.addr, f.other.addr))
			}), recoverylock.ErrLocked)
			require.EqualValues(t, 10000, f.balance(f.listed.addr))
		})
	}
}

func TestRecoveryLockUnlistedBankBehaviorAndPayouts(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		name := "inactive"
		if enabled {
			name = "active"
		}
		t.Run(name, func(t *testing.T) {
			f := newRecoveryFixture(t, enabled)
			msg := banktypes.NewMsgSend(f.other.addr, f.listed.addr, recoveryCoins(10))
			tx := f.signed(t, []sdk.Msg{msg}, nil, nil, recoveryCoins(1), f.other)
			require.NoError(t, f.execute(t, tx, nil))
			require.NoError(t, f.app.BankKeeper.MintCoins(f.ctx, minttypes.ModuleName, recoveryCoins(20)))
			require.NoError(t, f.app.BankKeeper.SendCoinsFromModuleToAccount(f.ctx, minttypes.ModuleName, f.listed.addr, recoveryCoins(20)))
			require.EqualValues(t, 9989, f.balance(f.other.addr))
			require.EqualValues(t, 10030, f.balance(f.listed.addr))
			err := f.app.BankKeeper.SendCoins(f.ctx, f.listed.addr, f.recovery.addr, recoveryCoins(1))
			if enabled {
				require.ErrorIs(t, err, recoverylock.ErrLocked)
			} else {
				require.NoError(t, err)
			}
		})
	}
}

func TestRecoveryLockSignedRecoveryStaking(t *testing.T) {
	f := newRecoveryFixture(t, true)
	before := f
	before.ctx = f.ctx.WithBlockHeight(9)
	val := sdk.ValAddress(f.other.addr).String()
	zero := sdkmath.LegacyZeroDec()
	create, err := stakingtypes.NewMsgCreateValidator(val, ed25519.GenPrivKey().PubKey(),
		recoveryCoins(100)[0], stakingtypes.Description{Moniker: "fixture"},
		stakingtypes.NewCommissionRates(zero, zero, zero), sdkmath.OneInt())
	require.NoError(t, err)
	require.NoError(t, before.execute(t, before.signed(t, []sdk.Msg{create}, nil, nil, recoveryCoins(1), f.other), nil))
	delegate := &stakingtypes.MsgDelegate{DelegatorAddress: f.listed.addr.String(), ValidatorAddress: val, Amount: recoveryCoins(100)[0]}
	require.NoError(t, before.execute(t, before.signed(t, []sdk.Msg{delegate}, nil, nil, recoveryCoins(1), f.listed), nil))

	withdraw := &distrtypes.MsgWithdrawDelegatorReward{DelegatorAddress: f.listed.addr.String(), ValidatorAddress: val}
	undelegate := &stakingtypes.MsgUndelegate{DelegatorAddress: f.listed.addr.String(), ValidatorAddress: val, Amount: recoveryCoins(10)[0]}
	for _, msg := range []sdk.Msg{withdraw, undelegate} {
		tx := f.signed(t, []sdk.Msg{msg}, f.payer.addr, nil, recoveryCoins(1), f.listed, f.payer)
		require.NoError(t, f.execute(t, tx, nil), sdk.MsgTypeURL(msg))
	}
	require.EqualValues(t, 9998, f.balance(f.payer.addr))
	require.EqualValues(t, 9899, f.balance(f.listed.addr))
	validator := sdk.ValAddress(f.other.addr)
	pending, err := f.app.StakingKeeper.GetUnbondingDelegation(f.ctx, f.listed.addr, validator)
	require.NoError(t, err)
	require.Len(t, pending.Entries, 1)
	maturity := pending.Entries[0].CompletionTime
	f.app.recoveryLock.SetTestConfig(10, maturity.Unix()+1, f.recovery.addr,
		[]sdk.AccAddress{f.listed.addr}, []sdk.AccAddress{f.payer.addr, f.payer2.addr})
	paid, err := f.app.StakingKeeper.CompleteUnbonding(f.ctx.WithBlockTime(maturity), f.listed.addr, validator)
	require.NoError(t, err)
	require.Equal(t, recoveryCoins(10), paid)
	require.EqualValues(t, 9909, f.balance(f.listed.addr))

	require.NoError(t, f.app.DistrKeeper.SetDelegatorWithdrawAddr(f.ctx, f.listed.addr, f.other.addr))
	_, err = f.app.StakingKeeper.Unbond(f.ctx, f.listed.addr, validator, sdkmath.LegacyOneDec())
	require.NoError(t, err)
	withdrawAddress, err := f.app.DistrKeeper.GetDelegatorWithdrawAddr(f.ctx, f.listed.addr)
	require.NoError(t, err)
	require.Equal(t, f.listed.addr, withdrawAddress)
}

func TestRecoveryLockRecoveryVbankCreditsAndDebits(t *testing.T) {
	f := newRecoveryFixture(t, true)
	mod := vbank.NewAppModule(f.app.VbankKeeper)
	port := vbank.NewPortHandler(mod, f.app.VbankKeeper)
	_, err := port.Receive(f.ctx, fmt.Sprintf(`{"type":"VBANK_GIVE","recipient":%q,"denom":"ubld","amount":"5"}`, f.listed.addr.String()))
	require.NoError(t, err)
	_, err = port.Receive(f.ctx, fmt.Sprintf(`{"type":"VBANK_GRAB","sender":%q,"denom":"ubld","amount":"5"}`, f.listed.addr.String()))
	require.ErrorContains(t, err, recoverylock.ErrLocked.Error())
	require.EqualValues(t, 10005, f.balance(f.listed.addr))
}

func TestRecoveryLockMainnetStartupRequiresManifest(t *testing.T) {
	db := dbm.NewMemDB()
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	manifest, err := os.ReadFile("recoverylock/params.json")
	require.NoError(t, err)
	if strings.Contains(string(manifest), "SET_BEFORE_TAG") {
		require.Panics(t, func() { openRecoveryApp(t, db, "agoric-3") })
		return
	}
	require.NotNil(t, openRecoveryApp(t, db, "agoric-3"))

}

func TestRecoveryLockSwingSetPendingBundleOwner(t *testing.T) {
	f := newRecoveryFixture(t, true)
	msg := swingsettypes.NewMsgSendChunk(1, f.other.addr, 0, []byte("chunk"))
	pending := &swingsettypes.MsgInstallBundle{Submitter: f.listed.addr, ChunkedArtifact: &swingsettypes.ChunkedArtifact{}}
	install := func(ctx sdk.Context) {
		require.NoError(t, f.app.SwingSetKeeper.SetPendingBundleInstall(ctx, 1, pending))
	}
	tx := func() sdk.Tx { return f.signed(t, []sdk.Msg{msg}, nil, nil, recoveryCoins(1), f.other) }
	f.app.SwingSetKeeper.SetParams(f.ctx, swingsettypes.DefaultParams())
	f.app.SwingSetKeeper.SetState(f.ctx, swingsettypes.State{
		QueueAllowed: []swingsettypes.QueueSize{swingsettypes.NewQueueSize(swingsettypes.QueueInbound, 100)},
	})
	require.ErrorIs(t, f.execute(t, tx(), install), recoverylock.ErrLocked)
	install(f.ctx)
	require.ErrorIs(t, f.execute(t, tx(), nil), recoverylock.ErrLocked)
}

func TestRecoveryLockSwingSetActiveQueues(t *testing.T) {
	for _, tt := range []struct {
		name    string
		heights []int64
	}{
		{"activation and later active block", []int64{9, 10, 11}},
		{"first block above activation", []int64{11}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			f := newRecoveryFixture(t, true)
			queues := []string{swingsetkeeper.StoragePathHighPriorityQueue, swingsetkeeper.StoragePathActionQueue}
			listed := f.listed.addr.String()
			balance := `{"action":{"type":"VBANK_BALANCE_UPDATE"}}`
			unlisted := fmt.Sprintf(`{"action":{"type":"WALLET_ACTION","owner":%q}}`, f.other.addr.String())
			payout := `{"action":{"type":"VBANK_BALANCE_UPDATE","nonce":2}}`
			pending := []string{
				fmt.Sprintf(`{"action":{"type":"WALLET_ACTION","owner":%q}}`, listed),
				balance,
				fmt.Sprintf(`{"action":{"type":"WALLET_SPEND_ACTION","owner":%q}}`, listed),
				fmt.Sprintf(`{"action":{"type":"DELIVER_INBOUND","peer":%q}}`, listed),
				unlisted,
				fmt.Sprintf(`{"action":{"type":"PLEASE_PROVISION","submitter":%q}}`, listed),
				fmt.Sprintf(`{"action":{"type":"INSTALL_BUNDLE","submitter":%q}}`, listed),
				payout,
			}
			push := func(records []string) {
				for _, queue := range queues {
					for _, record := range records {
						require.NoError(t, f.app.VstorageKeeper.PushQueueItem(f.ctx, queue, record))
					}
				}
			}
			push(pending)
			for _, height := range tt.heights {
				expected := pending
				if height >= 10 {
					expected = []string{balance, unlisted, payout}
				}
				if height == 11 && len(tt.heights) > 1 {
					push(pending)
					expected = append(expected, balance, unlisted, payout)
				}
				_, err := f.app.PreBlocker(f.ctx.WithBlockHeight(height), nil)
				require.NoError(t, err)
				for _, queue := range queues {
					records, err := vstoragetesting.GetQueueItems(f.ctx, f.app.VstorageKeeper, queue)
					require.NoError(t, err)
					require.Equal(t, expected, records, "height %d queue %s", height, queue)
				}
			}
		})
	}
}

func TestRecoveryLockSwingSetQueueErrorPreservesEntries(t *testing.T) {
	f := newRecoveryFixture(t, true)
	highPriority := swingsetkeeper.StoragePathHighPriorityQueue
	regular := swingsetkeeper.StoragePathActionQueue
	records := []string{
		fmt.Sprintf(`{"action":{"type":"WALLET_ACTION","owner":%q}}`, f.listed.addr.String()),
		`{"action":{"type":"VBANK_BALANCE_UPDATE"}}`,
	}
	for _, record := range records {
		require.NoError(t, f.app.VstorageKeeper.PushQueueItem(f.ctx, highPriority, record))
		require.NoError(t, f.app.VstorageKeeper.PushQueueItem(f.ctx, regular, record))
	}
	require.NoError(t, f.app.VstorageKeeper.PushQueueItem(f.ctx, regular, "invalid record"))
	_, err := f.app.PreBlocker(f.ctx, nil)
	require.Error(t, err)
	got, err := vstoragetesting.GetQueueItems(f.ctx, f.app.VstorageKeeper, highPriority)
	require.NoError(t, err)
	require.Equal(t, records, got)
	got, err = vstoragetesting.GetQueueItems(f.ctx, f.app.VstorageKeeper, regular)
	require.NoError(t, err)
	require.Equal(t, append(records, "invalid record"), got)
}

func TestRecoveryLockSwingSetQueueStorageError(t *testing.T) {
	f := newRecoveryFixture(t, true)
	queue := swingsetkeeper.StoragePathActionQueue
	key := vstoragetypes.PathToEncodedKey(queue + ".head")
	store := runtime.NewKVStoreService(f.app.keys[vstoragetypes.StoreKey]).OpenKVStore(f.ctx)
	require.NoError(t, store.Set(key, []byte{1}))
	err := f.app.recoveryLock.PruneInboundQueue(f.ctx, f.app.VstorageKeeper, queue)
	require.ErrorContains(t, err, "recovery lock queue storage")
}

func TestRecoveryLockRegisteredRecoveryMessageInventory(t *testing.T) {
	f := newRecoveryFixture(t, true)
	urls := f.app.InterfaceRegistry().ListImplementations("cosmos.base.v1beta1.Msg")
	slices.Sort(urls)
	var routed []string
	for _, url := range urls {
		var msg sdk.Msg
		any := &types.Any{TypeUrl: url}
		require.NoError(t, f.app.InterfaceRegistry().UnpackAny(any, &msg))
		if f.app.MsgServiceRouter().Handler(msg) != nil {
			routed = append(routed, url)
			switch msg.(type) {
			case *banktypes.MsgSend, *banktypes.MsgMultiSend, *stakingtypes.MsgUndelegate,
				*distrtypes.MsgWithdrawDelegatorReward, *distrtypes.MsgSetWithdrawAddress:
				continue
			}
			t.Run(strings.TrimPrefix(url, "/"), func(t *testing.T) {
				msg := recoveryMessageWithSigner(t, f, url)
				builder := f.app.GetTxConfig().NewTxBuilder()
				require.NoError(t, builder.SetMsgs(msg))
				_, err := (recoverylock.Decorator{L: f.app.recoveryLock}).AnteHandle(f.ctx, builder.GetTx(), false,
					func(ctx sdk.Context, _ sdk.Tx, _ bool) (sdk.Context, error) { return ctx, nil })
				require.ErrorIs(t, err, recoverylock.ErrLocked)
			})
		}
	}
	require.Equal(t, []string{
		"/agoric.swingset.MsgCoreEval",
		"/agoric.swingset.MsgDeliverInbound",
		"/agoric.swingset.MsgInstallBundle",
		"/agoric.swingset.MsgProvision",
		"/agoric.swingset.MsgSendChunk",
		"/agoric.swingset.MsgWalletAction",
		"/agoric.swingset.MsgWalletSpendAction",
		"/agoric.vibc.MsgSendPacket",
		"/cosmos.auth.v1beta1.MsgUpdateParams",
		"/cosmos.authz.v1beta1.MsgExec",
		"/cosmos.authz.v1beta1.MsgGrant",
		"/cosmos.authz.v1beta1.MsgRevoke",
		"/cosmos.bank.v1beta1.MsgMultiSend",
		"/cosmos.bank.v1beta1.MsgSend",
		"/cosmos.bank.v1beta1.MsgSetSendEnabled",
		"/cosmos.bank.v1beta1.MsgUpdateParams",
		"/cosmos.distribution.v1beta1.MsgCommunityPoolSpend",
		"/cosmos.distribution.v1beta1.MsgDepositValidatorRewardsPool",
		"/cosmos.distribution.v1beta1.MsgFundCommunityPool",
		"/cosmos.distribution.v1beta1.MsgSetWithdrawAddress",
		"/cosmos.distribution.v1beta1.MsgUpdateParams",
		"/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward",
		"/cosmos.distribution.v1beta1.MsgWithdrawValidatorCommission",
		"/cosmos.evidence.v1beta1.MsgSubmitEvidence",
		"/cosmos.feegrant.v1beta1.MsgGrantAllowance",
		"/cosmos.feegrant.v1beta1.MsgPruneAllowances",
		"/cosmos.feegrant.v1beta1.MsgRevokeAllowance",
		"/cosmos.gov.v1.MsgCancelProposal",
		"/cosmos.gov.v1.MsgDeposit",
		"/cosmos.gov.v1.MsgExecLegacyContent",
		"/cosmos.gov.v1.MsgSubmitProposal",
		"/cosmos.gov.v1.MsgUpdateParams",
		"/cosmos.gov.v1.MsgVote",
		"/cosmos.gov.v1.MsgVoteWeighted",
		"/cosmos.gov.v1beta1.MsgDeposit",
		"/cosmos.gov.v1beta1.MsgSubmitProposal",
		"/cosmos.gov.v1beta1.MsgVote",
		"/cosmos.gov.v1beta1.MsgVoteWeighted",
		"/cosmos.mint.v1beta1.MsgUpdateParams",
		"/cosmos.slashing.v1beta1.MsgUnjail",
		"/cosmos.slashing.v1beta1.MsgUpdateParams",
		"/cosmos.staking.v1beta1.MsgBeginRedelegate",
		"/cosmos.staking.v1beta1.MsgCancelUnbondingDelegation",
		"/cosmos.staking.v1beta1.MsgCreateValidator",
		"/cosmos.staking.v1beta1.MsgDelegate",
		"/cosmos.staking.v1beta1.MsgEditValidator",
		"/cosmos.staking.v1beta1.MsgUndelegate",
		"/cosmos.staking.v1beta1.MsgUpdateParams",
		"/cosmos.upgrade.v1beta1.MsgCancelUpgrade",
		"/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade",
		"/cosmos.vesting.v1beta1.MsgClawback",
		"/cosmos.vesting.v1beta1.MsgCreateClawbackVestingAccount",
		"/cosmos.vesting.v1beta1.MsgCreatePeriodicVestingAccount",
		"/cosmos.vesting.v1beta1.MsgCreatePermanentLockedAccount",
		"/cosmos.vesting.v1beta1.MsgCreateVestingAccount",
		"/cosmos.vesting.v1beta1.MsgReturnGrants",
		"/ibc.applications.interchain_accounts.host.v1.MsgModuleQuerySafe",
		"/ibc.applications.interchain_accounts.host.v1.MsgUpdateParams",
		"/ibc.applications.transfer.v1.MsgTransfer",
		"/ibc.applications.transfer.v1.MsgUpdateParams",
		"/ibc.core.channel.v1.MsgAcknowledgement",
		"/ibc.core.channel.v1.MsgChannelCloseConfirm",
		"/ibc.core.channel.v1.MsgChannelCloseInit",
		"/ibc.core.channel.v1.MsgChannelOpenAck",
		"/ibc.core.channel.v1.MsgChannelOpenConfirm",
		"/ibc.core.channel.v1.MsgChannelOpenInit",
		"/ibc.core.channel.v1.MsgChannelOpenTry",
		"/ibc.core.channel.v1.MsgRecvPacket",
		"/ibc.core.channel.v1.MsgTimeout",
		"/ibc.core.channel.v1.MsgTimeoutOnClose",
		"/ibc.core.channel.v2.MsgAcknowledgement",
		"/ibc.core.channel.v2.MsgRecvPacket",
		"/ibc.core.channel.v2.MsgSendPacket",
		"/ibc.core.channel.v2.MsgTimeout",
		"/ibc.core.client.v1.MsgCreateClient",
		"/ibc.core.client.v1.MsgDeleteClientCreator",
		"/ibc.core.client.v1.MsgIBCSoftwareUpgrade",
		"/ibc.core.client.v1.MsgRecoverClient",
		"/ibc.core.client.v1.MsgSubmitMisbehaviour",
		"/ibc.core.client.v1.MsgUpdateClient",
		"/ibc.core.client.v1.MsgUpdateParams",
		"/ibc.core.client.v1.MsgUpgradeClient",
		"/ibc.core.client.v2.MsgRegisterCounterparty",
		"/ibc.core.client.v2.MsgUpdateClientConfig",
		"/ibc.core.connection.v1.MsgConnectionOpenAck",
		"/ibc.core.connection.v1.MsgConnectionOpenConfirm",
		"/ibc.core.connection.v1.MsgConnectionOpenInit",
		"/ibc.core.connection.v1.MsgConnectionOpenTry",
		"/ibc.core.connection.v1.MsgUpdateParams",
	}, routed, "routed message inventory")
}

// Construct each registered message with its annotated signer to cover the
// default policy independently of the message server's field validation.
func recoveryMessageWithSigner(t *testing.T, f recoveryFixture, url string) sdk.Msg {
	t.Helper()
	desc, err := gogoproto.HybridResolver.FindDescriptorByName(protoreflect.FullName(strings.TrimPrefix(url, "/")))
	require.NoError(t, err)
	m := dynamicpb.NewMessage(desc.(protoreflect.MessageDescriptor))
	signers := proto.GetExtension(m.Descriptor().Options(), msgv1.E_Signer).([]string)
	if len(signers) == 0 {
		switch {
		case strings.HasSuffix(url, "MsgWalletAction"), strings.HasSuffix(url, "MsgWalletSpendAction"):
			signers = []string{"owner"}
		case strings.HasPrefix(url, "/agoric.swingset."):
			signers = []string{"submitter"}
		case strings.HasPrefix(url, "/agoric.vibc."):
			signers = []string{"sender"}
		}
	}
	require.NotEmpty(t, signers)
	for _, name := range signers {
		field := m.Descriptor().Fields().ByName(protoreflect.Name(name))
		require.NotNil(t, field, name)
		switch field.Kind() {
		case protoreflect.BytesKind:
			m.Set(field, protoreflect.ValueOfBytes(f.listed.addr))
		case protoreflect.StringKind:
			addr := f.listed.addr.String()
			if strings.HasPrefix(name, "validator_") {
				addr = sdk.ValAddress(f.listed.addr).String()
			}
			m.Set(field, protoreflect.ValueOfString(addr))
		default:
			t.Fatalf("unsupported signer kind %s", field.Kind())
		}
	}
	data, err := proto.Marshal(m)
	require.NoError(t, err)
	var msg sdk.Msg
	require.NoError(t, f.app.InterfaceRegistry().UnpackAny(&types.Any{TypeUrl: url, Value: data}, &msg))
	return msg
}
