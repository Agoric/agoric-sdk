package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"

	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/cosmos/iavl"
	"github.com/stretchr/testify/require"
	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/opt"
	"github.com/syndtr/goleveldb/leveldb/util"

	"cosmossdk.io/log"
	"cosmossdk.io/store/metrics"
	pruningtypes "cosmossdk.io/store/pruning/types"
	"cosmossdk.io/store/rootmulti"
	storetypes "cosmossdk.io/store/types"
)

const heights = 30

func openStore(t *testing.T, dir string, pruning pruningtypes.PruningOptions, names ...string) (*rootmulti.Store, map[string]storetypes.StoreKey, dbm.DB) {
	t.Helper()
	db, err := dbm.NewGoLevelDB("application", dir, nil)
	require.NoError(t, err)
	rs := rootmulti.NewStore(db, log.NewNopLogger(), metrics.NewNoOpMetrics())
	rs.SetPruning(pruning)
	rs.SetIAVLSyncPruning(true) // otherwise pruning may not happen before closing
	keys := map[string]storetypes.StoreKey{}
	for _, name := range names {
		keys[name] = storetypes.NewKVStoreKey(name)
		rs.MountStoreWithDB(keys[name], storetypes.StoreTypeIAVL, nil)
	}
	require.NoError(t, rs.LoadLatestVersion())
	return rs, keys, db
}

// makeNode creates an application.db and blockstore.db using the SDK's own
// store, covering each form that a root can take.
func makeNode(t *testing.T, pruning pruningtypes.PruningOptions) (dir string, appHash []byte) {
	t.Helper()
	dir = t.TempDir()
	rs, keys, db := openStore(t, dir, pruning, "bank", "empty", "rare", "single", "swingset")
	blocks, err := leveldb.OpenFile(filepath.Join(dir, "blockstore.db"), nil)
	require.NoError(t, err)

	for h := 1; h <= heights; h++ {
		for i := range 20 {
			key := fmt.Appendf(nil, "k%03d", (h*7+i*3)%50)
			rs.GetCommitKVStore(keys["bank"]).Set(key, fmt.Appendf(nil, "bank %d %d", h, i))
			rs.GetCommitKVStore(keys["swingset"]).Set(key, bytes.Repeat([]byte{byte(h)}, 100))
		}
		if h%10 == 1 { // other heights refer to an earlier root
			rs.GetCommitKVStore(keys["rare"]).Set([]byte{byte(h)}, []byte("x"))
		}
		if h == 5 { // the root is a leaf
			rs.GetCommitKVStore(keys["single"]).Set([]byte("only"), []byte("leaf"))
		}
		if h == 20 { // the root becomes a node from an earlier height
			rs.GetCommitKVStore(keys["rare"]).Delete([]byte{1})
		}
		id := rs.Commit()
		require.EqualValues(t, h, id.Version)
		appHash = id.Hash
		meta := cmtproto.BlockMeta{Header: cmtproto.Header{Height: id.Version + 1, AppHash: id.Hash}}
		value, err := meta.Marshal()
		require.NoError(t, err)
		require.NoError(t, blocks.Put(fmt.Appendf(nil, "H:%d", id.Version+1), value, nil))
	}
	require.NoError(t, blocks.Close())
	if pruning.Strategy != pruningtypes.PruningNothing {
		require.NoError(t, rs.PruneStores(heights-10))
	}
	require.NoError(t, db.Close())
	return dir, appHash
}

func change(t *testing.T, path string, f func(db *leveldb.DB)) {
	t.Helper()
	db, err := leveldb.OpenFile(path, nil)
	require.NoError(t, err)
	f(db)
	require.NoError(t, db.Close())
}

func TestCopy(t *testing.T) {
	for name, tc := range map[string]struct {
		pruning pruningtypes.PruningOptions
		first   int // height of the first root
	}{
		"archive": {pruningtypes.NewPruningOptions(pruningtypes.PruningNothing), 1},
		"pruned":  {pruningtypes.NewCustomPruningOptions(5, 10), heights - 5},
	} {
		t.Run(name, func(t *testing.T) {
			pruning := tc.pruning
			dir, appHash := makeNode(t, pruning)
			src := filepath.Join(dir, "application.db")
			blocks := filepath.Join(dir, "blockstore.db")
			// Keys that the tool does not know about must be kept.
			change(t, src, func(db *leveldb.DB) {
				for _, k := range []string{"a", "s/k:odd", "s/pruneheights", "zzz", "\xff\xff\xff\xff\xffz"} {
					require.NoError(t, db.Put([]byte(k), []byte("unknown"), nil))
				}
			})

			dstDir := t.TempDir()
			dst := filepath.Join(dstDir, "application.db")
			var out bytes.Buffer
			require.NoError(t, run(&out, []string{"copy", "-skip", "swingset", "-blockstore", blocks, src, dst}))
			t.Log(out.String())
			require.Contains(t, out.String(), fmt.Sprintf("%d match a block header", heights))
			for _, store := range []string{"bank", "empty", "rare", "single"} {
				require.Regexp(t, fmt.Sprintf(`%s +%d roots match \(heights %d to %d\)`, store, heights+1-tc.first, tc.first, heights), out.String())
			}
			if tc.first == 1 {
				require.NotContains(t, out.String(), "listed heights")
			} else {
				require.Regexp(t, fmt.Sprintf(`bank +no root for %d listed heights \(between 1 and %d\)`, tc.first-1, tc.first-1), out.String())
				require.NotRegexp(t, `swingset +no`, out.String())
			}
			require.NoError(t, run(io.Discard, []string{"check", "-skip", "swingset", dst}))
			require.ErrorContains(t, run(io.Discard, []string{"check", dst}), "swingset: root at latest height")

			// Compare without relying on the tool's own checks.
			require.Equal(t, entries(t, src, "s/k:swingset/"), entries(t, dst, ""))

			// The SDK can use the copy, history included.
			old, oldKeys, oldDB := openStore(t, dir, pruning, "bank", "rare", "single", "empty", "swingset")
			rs, keys, db := openStore(t, dstDir, pruning, "bank", "rare", "single", "empty")
			defer oldDB.Close()
			defer db.Close()
			require.EqualValues(t, heights, rs.LastCommitID().Version)
			require.Equal(t, appHash, rs.LastCommitID().Hash)
			at := int64(heights - 3)
			was, err := old.CacheMultiStoreWithVersion(at)
			require.NoError(t, err)
			is, err := rs.CacheMultiStoreWithVersion(at)
			require.NoError(t, err)
			for i := range 50 {
				key := fmt.Appendf(nil, "k%03d", i)
				require.Equal(t, was.GetKVStore(oldKeys["bank"]).Get(key), is.GetKVStore(keys["bank"]).Get(key))
			}
			rs.GetCommitKVStore(keys["bank"]).Set([]byte("new"), []byte("value"))
			require.EqualValues(t, heights+1, rs.Commit().Version)
		})
	}
}

func entries(t *testing.T, path, without string) map[string]string {
	t.Helper()
	db, err := openReadOnly(path)
	require.NoError(t, err)
	defer db.Close()
	all := map[string]string{}
	it := db.NewIterator(nil, nil)
	defer it.Release()
	for it.Next() {
		if without == "" || !bytes.HasPrefix(it.Key(), []byte(without)) {
			all[string(it.Key())] = string(it.Value())
		}
	}
	require.NoError(t, it.Error())
	return all
}

func TestCopyRefuses(t *testing.T) {
	dir, _ := makeNode(t, pruningtypes.NewPruningOptions(pruningtypes.PruningNothing))
	src := filepath.Join(dir, "application.db")
	dst := filepath.Join(t.TempDir(), "copy.db")
	require.ErrorContains(t, copyDB(io.Discard, src, dst, copyOptions{skip: []string{"swingsets"}}), "not found")
	require.NoError(t, os.Mkdir(dst+partialSuffix, 0o755))
	require.ErrorContains(t, copyDB(io.Discard, src, dst, copyOptions{}), "already exists")
	require.NoDirExists(t, dst)
	require.NoError(t, os.Remove(dst+partialSuffix))

	// Only the same copy can be continued.
	failed := errors.New("interrupted")
	orphans := copyOptions{skip: []string{"swingset"}, dropOrphans: true}
	interrupted := orphans
	interrupted.onCheckpoint = func() error { return failed }
	require.ErrorContains(t, copyDB(io.Discard, src, dst, interrupted), failed.Error())
	require.ErrorContains(t, copyDB(io.Discard, src, dst, copyOptions{skip: orphans.skip}), "other options")
	change(t, src, func(*leveldb.DB) {}) // even without any write
	require.ErrorContains(t, copyDB(io.Discard, src, dst, orphans), "source is different")
	require.NoDirExists(t, dst)
}

// Interrupt a copy at each checkpoint, as if the machine had crashed later on.
func TestResume(t *testing.T) {
	pruning := pruningtypes.NewPruningOptions(pruningtypes.PruningNothing)
	dir, _ := makeNode(t, pruning)
	src := filepath.Join(dir, "application.db")
	makeLegacy(t, src, "bank")
	// Follow the orphans with new nodes that are large enough for a checkpoint,
	// so that there is one on each side of the dropped part.
	const checkpointSize = 20_000
	rs, keys, db := openStore(t, dir, pruning, "bank", "empty", "rare", "single", "swingset")
	for i := range 3 {
		rs.GetCommitKVStore(keys["bank"]).Set(fmt.Appendf(nil, "k%03d", i), make([]byte, checkpointSize))
		rs.Commit()
	}
	require.NoError(t, db.Close())
	opts := copyOptions{skip: []string{"single"}, latest: []string{"swingset", "rare"}, dropOrphans: true}
	opts.checkpointSize = checkpointSize
	whole := filepath.Join(t.TempDir(), "whole.db")
	checkpoints := 0
	counted := opts
	counted.onCheckpoint = func() error { checkpoints++; return nil }
	require.NoError(t, copyDB(io.Discard, src, whole, counted))
	require.Greater(t, checkpoints, 10)
	require.NoFileExists(t, filepath.Join(whole, progressFile))
	want := entries(t, whole, "")

	for i := 2; i <= checkpoints; i++ {
		// Stop at checkpoint i, but with the progress file from the one before.
		// The DB is then ahead, as after a crash.
		image := filepath.Join(t.TempDir(), "copy.db")
		progressPath := filepath.Join(image+partialSuffix, progressFile)
		interrupted := opts
		n := 0
		var previous []byte
		interrupted.onCheckpoint = func() (err error) {
			if n++; n == i {
				return errors.New("interrupted")
			}
			previous, err = os.ReadFile(progressPath)
			return err
		}
		require.ErrorContains(t, copyDB(io.Discard, src, image, interrupted), "interrupted")
		require.NoError(t, os.WriteFile(progressPath, previous, 0o600))

		// Writes after the last flush can be damaged.
		change(t, image+partialSuffix, func(db *leveldb.DB) {
			require.NoError(t, db.Put([]byte("s/k:swingset/s\xff"), []byte("left over"), nil))
			require.NoError(t, db.Put([]byte("zzz"), bytes.Repeat([]byte("lost"), 100), nil))
		})
		journals, err := filepath.Glob(filepath.Join(image+partialSuffix, "*.log"))
		require.NoError(t, err)
		require.Len(t, journals, 1)
		info, err := os.Stat(journals[0])
		require.NoError(t, err)
		require.NoError(t, os.Truncate(journals[0], info.Size()-50))

		var out bytes.Buffer
		require.NoError(t, copyDB(&out, src, image, opts), "checkpoint %d", i)
		require.Contains(t, out.String(), "continuing")
		require.Equal(t, want, entries(t, image, ""), "checkpoint %d", i)
	}
}

func TestCheckFindsDamage(t *testing.T) {
	bankRoot := string(storeRange("bank").Start) + string(nodeKey(12, 1))
	for name, tc := range map[string]struct {
		db, key string
		edit    func(value []byte) []byte
		want    string
	}{
		"changed root": {"application.db", bankRoot, func(v []byte) []byte {
			v[len(v)-20]++ // inside the hash or a child key
			return bytes.Replace(v, v[8:20], make([]byte, 12), 1)
		}, "bank: root at height 12"},
		"changed commit info": {"application.db", "s/12", func(v []byte) []byte {
			info := new(storetypes.CommitInfo)
			_ = info.Unmarshal(v)
			info.StoreInfos = info.StoreInfos[1:]
			v, _ = info.Marshal()
			return v
		}, "commit info 12 gives app hash"},
		"missing latest root": {"application.db", string(storeRange("bank").Start) + string(nodeKey(heights, 1)), nil, "bank: root at latest height"},
	} {
		t.Run(name, func(t *testing.T) {
			dir, _ := makeNode(t, pruningtypes.NewPruningOptions(pruningtypes.PruningNothing))
			change(t, filepath.Join(dir, tc.db), func(db *leveldb.DB) {
				if tc.edit == nil {
					require.NoError(t, db.Delete([]byte(tc.key), nil))
					return
				}
				v, err := db.Get([]byte(tc.key), nil)
				require.NoError(t, err)
				require.NoError(t, db.Put([]byte(tc.key), tc.edit(v), nil))
			})
			err := run(io.Discard, []string{"check", "-blockstore", filepath.Join(dir, "blockstore.db"), filepath.Join(dir, "application.db")})
			require.ErrorContains(t, err, tc.want)
		})
	}
}

// The comparison with the source must not depend on the hash checks, which
// only cover roots.
func TestCheckComparesToSource(t *testing.T) {
	dir, _ := makeNode(t, pruningtypes.NewPruningOptions(pruningtypes.PruningNothing))
	path := filepath.Join(dir, "application.db")
	db, err := openReadOnly(path)
	require.NoError(t, err)
	ranges, err := findRanges(db)
	require.NoError(t, err)
	copied, err := writeCopy(io.Discard, db, t.TempDir(), ranges, copyOptions{}, newProgress("", copyOptions{}))
	require.NoError(t, err)
	require.NoError(t, checkDB(io.Discard, db, ranges, copied, nil, ""))
	require.NoError(t, db.Close())

	change(t, path, func(db *leveldb.DB) {
		require.NoError(t, db.Put([]byte(string(storeRange("bank").Start)+string(nodeKey(12, 2))), []byte("bad"), nil))
	})
	db, err = openReadOnly(path)
	require.NoError(t, err)
	defer db.Close()
	require.ErrorContains(t, checkDB(io.Discard, db, ranges, copied, nil, ""), "bank: copy differs")
}

// Run all tests with several parts per store.
func init() { partSize = 4 * opt.KiB }

func TestSplitRanges(t *testing.T) {
	_, path := makeDropSource(t)
	db, err := openReadOnly(path)
	require.NoError(t, err)
	defer db.Close()
	ranges, err := findRanges(db)
	require.NoError(t, err)
	parts, err := splitRanges(path, ranges)
	require.NoError(t, err)
	require.Greater(t, len(parts), len(ranges)+3)

	// Putting them back together gives the same ranges.
	var joined []keyRange
	for _, p := range parts {
		if n := len(joined); n > 0 && joined[n-1].Store == p.Store {
			require.Equal(t, joined[n-1].Limit, p.Start)
			require.Less(t, string(p.Start), string(append(p.Limit, 0xff)))
			joined[n-1].Limit = p.Limit
		} else {
			joined = append(joined, p)
		}
	}
	require.Equal(t, ranges, joined)

	// So does leaving out orphans from each part.
	opts := copyOptions{dropOrphans: true}
	for _, r := range ranges {
		if r.Store == "" {
			continue
		}
		cut := append(orphanRange(r.Store).Start, 'x') // in the middle of them
		var kept []util.Range
		for _, part := range []util.Range{{Start: r.Start, Limit: cut}, {Start: cut, Limit: r.Limit}} {
			kept = append(kept, opts.kept(keyRange{r.Store, part})...)
		}
		require.Equal(t, opts.kept(r), kept)
	}
}

// Reading stores in parts must not change what is checked, or what is found.
func TestCheckInParts(t *testing.T) {
	_, path := makeDropSource(t)
	check := func(size uint64) (string, error) {
		defer func(was uint64) { partSize = was }(partSize)
		partSize = size
		var out bytes.Buffer
		err := run(&out, []string{"check", "-source", path, path})
		return out.String(), err
	}
	whole, err := check(1 << 40)
	require.NoError(t, err)
	parts, err := check(4 * opt.KiB)
	require.NoError(t, err)
	require.Equal(t, whole, parts)
	require.Contains(t, whole, fmt.Sprintf("%d roots match (heights 1 to %d)", heights, heights))

	// The last root of a store is not in its first part.
	change(t, path, func(db *leveldb.DB) {
		prefix := storeRange("swingset").Start
		previous, err := db.Get(slices.Concat(prefix, nodeKey(heights-1, 1)), nil)
		require.NoError(t, err)
		require.NoError(t, db.Put(slices.Concat(prefix, nodeKey(heights, 1)), previous, nil))
	})
	_, err = check(4 * opt.KiB)
	require.ErrorContains(t, err, fmt.Sprintf("swingset: root at height %d", heights))
}

// A store that was dropped along with its data still shows up in the report.
func TestCheckReportsMissingData(t *testing.T) {
	dir, _ := makeNode(t, pruningtypes.NewPruningOptions(pruningtypes.PruningNothing))
	path := filepath.Join(dir, "application.db")
	change(t, path, func(db *leveldb.DB) {
		for h := int64(5); h <= 9; h++ {
			info, err := getCommitInfo(db, h)
			require.NoError(t, err)
			info.StoreInfos = append(info.StoreInfos,
				storetypes.StoreInfo{Name: "dropped", CommitId: storetypes.CommitID{Version: h, Hash: make([]byte, 32)}},
				storetypes.StoreInfo{Name: "mem_capability"})
			value, err := info.Marshal()
			require.NoError(t, err)
			require.NoError(t, db.Put(commitInfoKey(h), value, nil))
		}
		// A hole in the history of a store that is still there.
		for _, h := range []int64{12, 14} {
			require.NoError(t, db.Delete([]byte(string(storeRange("bank").Start)+string(nodeKey(h, 1))), nil))
		}
	})
	var out bytes.Buffer
	require.NoError(t, run(&out, []string{"check", path}))
	require.Regexp(t, `dropped +no data at all for 5 listed heights \(between 5 and 9\)`, out.String())
	require.Regexp(t, `bank +no root for 2 listed heights \(between 12 and 14\)`, out.String())
	require.NotContains(t, out.String(), "mem_capability")
}

func TestCopyLatest(t *testing.T) {
	pruning := pruningtypes.NewPruningOptions(pruningtypes.PruningNothing)
	names := []string{"bank", "empty", "rare", "single", "swingset"}
	dir, appHash := makeNode(t, pruning)
	dstDir := t.TempDir()
	dst := filepath.Join(dstDir, "application.db")
	var out bytes.Buffer
	// These cover an ordinary root, an empty tree, a leaf from an earlier
	// height, and an unchanged root.
	require.NoError(t, run(&out, []string{
		"copy", "-latest", "swingset,empty,single,rare", "-blockstore", filepath.Join(dir, "blockstore.db"),
		filepath.Join(dir, "application.db"), dst,
	}))
	t.Log(out.String())
	for name, roots := range map[string]string{
		"swingset": `1 roots match \(heights 30 to 30\)`,
		"empty":    `1 roots match \(heights 30 to 30\)`,
		"rare":     `2 roots match \(heights 21 to 30\)`,
		"single":   `2 roots match \(heights 5 to 30\)`,
	} {
		require.Regexp(t, name+" +"+roots, out.String())
	}
	require.Contains(t, out.String(), "bank                     30 roots match")

	// The SDK refuses to read an earlier height if any store lacks it, but
	// can do so once these stores are gone from the software.
	rs, keys, db := openStore(t, dstDir, pruning, names...)
	_, err := rs.CacheMultiStoreWithVersion(10)
	require.ErrorContains(t, err, "version does not exist")
	require.NoError(t, db.Close())
	rs, _, db = openStore(t, dstDir, pruning, "bank")
	_, err = rs.CacheMultiStoreWithVersion(10)
	require.NoError(t, err)
	require.NoError(t, db.Close())

	// A node that still has all stores can continue, with the same results.
	old, oldKeys, oldDB := openStore(t, dir, pruning, names...)
	rs, keys, db = openStore(t, dstDir, pruning, names...)
	defer oldDB.Close()
	defer db.Close()
	require.Equal(t, appHash, rs.LastCommitID().Hash)
	for range 5 {
		for _, name := range names {
			for i := range 10 {
				key, value := fmt.Appendf(nil, "k%03d", i*5), fmt.Appendf(nil, "after %d", old.LastCommitID().Version)
				old.GetCommitKVStore(oldKeys[name]).Set(key, value)
				rs.GetCommitKVStore(keys[name]).Set(key, value)
			}
		}
		require.Equal(t, old.Commit(), rs.Commit())
	}
	require.NoError(t, rs.PruneStores(heights+2))
	require.Equal(t, old.Commit(), rs.Commit())
}

// makeLegacy rewrites a store into the format used before iavl v1.
func makeLegacy(t *testing.T, path, store string) {
	t.Helper()
	change(t, path, func(db *leveldb.DB) {
		prefix := storeRange(store).Start
		tree := iavl.NewMutableTree(prefixDB{db, prefix}, 0, true, log.NewNopLogger())
		_, err := tree.Load()
		require.NoError(t, err)
		legacy := new(leveldb.Batch)
		put := func(kind byte, key, value []byte) {
			legacy.Put(slices.Concat(prefix, []byte{kind}, key), value)
		}

		type hashed struct {
			hash []byte
			size int64
		}
		seen := map[string]int64{} // the first height that has each node
		for h := int64(1); h <= heights; h++ {
			at, err := tree.GetImmutable(h)
			require.NoError(t, err)
			exporter, err := at.Export()
			require.NoError(t, err)
			var stack []hashed
			now := map[string]bool{}
			for {
				node, err := exporter.Next()
				if err != nil {
					require.ErrorIs(t, err, iavl.ErrorExportDone)
					break
				}
				size := int64(1)
				var body []byte // what follows the header, both in the node and in its hash
				var hashedBody []byte
				if node.Height == 0 {
					valueHash := sha256.Sum256(node.Value)
					body = appendBytes(nil, node.Value)
					hashedBody = appendBytes(appendBytes(nil, node.Key), valueHash[:])
				} else {
					left, right := stack[len(stack)-2], stack[len(stack)-1]
					stack = stack[:len(stack)-2]
					size = left.size + right.size
					body = appendBytes(appendBytes(nil, left.hash), right.hash)
					hashedBody = body
				}
				header := binary.AppendVarint(nil, int64(node.Height))
				header = binary.AppendVarint(header, size)
				header = binary.AppendVarint(header, node.Version)
				hash := sha256.Sum256(slices.Concat(header, hashedBody))
				put('n', hash[:], slices.Concat(appendBytes(header, node.Key), body))
				stack = append(stack, hashed{hash[:], size})
				now[string(hash[:])] = true
				if _, ok := seen[string(hash[:])]; !ok {
					seen[string(hash[:])] = h
				}
			}
			exporter.Close()
			require.Len(t, stack, 1)
			require.Equal(t, at.Hash(), stack[0].hash)
			height := func(h int64) []byte { return binary.BigEndian.AppendUint64(nil, uint64(h)) }
			put('r', height(h), stack[0].hash)
			for hash, first := range seen {
				if !now[hash] {
					put('o', slices.Concat(height(h-1), height(first), []byte(hash)), []byte(hash))
					delete(seen, hash)
				}
			}
		}

		it := db.NewIterator(util.BytesPrefix(slices.Concat(prefix, []byte("s"))), nil)
		for it.Next() {
			legacy.Delete(slices.Clone(it.Key()))
		}
		it.Release()
		require.NoError(t, it.Error())
		require.NoError(t, db.Write(legacy, nil))
	})
}

func TestDropOrphans(t *testing.T) {
	pruning := pruningtypes.NewPruningOptions(pruningtypes.PruningNothing)
	names := []string{"bank", "empty", "rare", "single", "swingset"}
	dir, _ := makeNode(t, pruning)
	src := filepath.Join(dir, "application.db")
	makeLegacy(t, src, "bank")

	// Have some history in the new format too.
	rs, keys, db := openStore(t, dir, pruning, names...)
	for h := range 5 {
		rs.GetCommitKVStore(keys["bank"]).Set([]byte("k001"), fmt.Appendf(nil, "new format %d", h))
		rs.Commit()
	}
	require.NoError(t, db.Close())

	orphans := string(orphanRange("bank").Start)
	want := entries(t, src, orphans)
	require.Greater(t, len(entries(t, src, "")), len(want)+100)

	dstDir := t.TempDir()
	dst := filepath.Join(dstDir, "application.db")
	require.NoError(t, run(io.Discard, []string{"copy", "-drop-orphans", src, dst}))
	require.Equal(t, want, entries(t, dst, ""))
	require.Error(t, run(io.Discard, []string{"check", "-drop-orphans", dst}))

	// Every height reads the same, and new blocks give the same hashes.
	old, oldKeys, oldDB := openStore(t, dir, pruning, names...)
	rs, keys, db = openStore(t, dstDir, pruning, names...)
	defer oldDB.Close()
	defer db.Close()
	compare := func() {
		for h := int64(1); h <= old.LastCommitID().Version; h++ {
			was, err := old.CacheMultiStoreWithVersion(h)
			require.NoError(t, err)
			is, err := rs.CacheMultiStoreWithVersion(h)
			require.NoError(t, err)
			for _, name := range names {
				a, b := contents(was.GetKVStore(oldKeys[name])), contents(is.GetKVStore(keys[name]))
				require.Equal(t, a, b, "%s at height %d", name, h)
				require.True(t, name != "bank" || len(a) >= 20)
			}
		}
	}
	compare()
	for i := range 40 {
		key := fmt.Appendf(nil, "k%03d", i)
		old.GetCommitKVStore(oldKeys["bank"]).Set(key, []byte("later"))
		rs.GetCommitKVStore(keys["bank"]).Set(key, []byte("later"))
		require.Equal(t, old.Commit(), rs.Commit())
	}
	compare()
}

func contents(store storetypes.KVStore) map[string]string {
	all := map[string]string{}
	it := store.Iterator(nil, nil)
	defer it.Close()
	for ; it.Valid(); it.Next() {
		all[string(it.Key())] = string(it.Value())
	}
	return all
}

func appendBytes(b, x []byte) []byte {
	return append(binary.AppendUvarint(b, uint64(len(x))), x...)
}

func TestRoots(t *testing.T) {
	dir, _ := makeNode(t, pruningtypes.NewPruningOptions(pruningtypes.PruningNothing))
	path := filepath.Join(dir, "application.db")
	db, err := openReadOnly(path)
	require.NoError(t, err)
	info, err := getCommitInfo(db, heights)
	require.NoError(t, err)
	require.NoError(t, db.Close())
	var out bytes.Buffer
	require.NoError(t, run(&out, []string{"roots", fmt.Sprint(heights), path}))
	for _, s := range info.StoreInfos {
		require.Regexp(t, fmt.Sprintf(`(?m)^%s +%x$`, s.Name, s.CommitId.Hash), out.String())
	}
	require.ErrorContains(t, run(&out, []string{"roots", fmt.Sprint(heights + 1), path}), "commit info")
}
