package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"runtime"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"

	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"
	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/opt"
	"github.com/syndtr/goleveldb/leveldb/util"

	storetypes "cosmossdk.io/store/types"
)

const latestVersionKey = "s/latest"

func commitInfoKey(version int64) []byte { return fmt.Appendf(nil, "s/%d", version) }

func getCommitInfo(db *leveldb.DB, version int64) (*storetypes.CommitInfo, error) {
	value, err := db.Get(commitInfoKey(version), nil)
	if err != nil {
		return nil, err
	}
	info := new(storetypes.CommitInfo)
	if err := info.Unmarshal(value); err != nil {
		return nil, fmt.Errorf("commit info %d: %s", version, err)
	}
	return info, nil
}

func storeHash(info *storetypes.CommitInfo, name string) ([]byte, bool) {
	for _, s := range info.StoreInfos {
		if s.Name == name {
			return s.CommitId.Hash, true
		}
	}
	return nil, false
}

// rootStats counts what happened to the tree roots of one store.
type rootStats struct {
	matched  int64
	unlisted int64 // no commit info lists this store at that height
	first    int64
	last     int64
}

// checkDB reads the entire DB. It checks that
//   - it has the same entries as when they were copied, if given
//   - skipped stores are absent
//   - each tree root has the hash listed in the commit info of its height
//   - the latest commit info has a root for every store it lists
//   - each commit info gives the app hash of the next block header, if given a
//     block store
//
// It does not check tree nodes other than the roots.
func checkDB(out io.Writer, db *leveldb.DB, ranges []keyRange, copied []copiedRange, skip []string, blockstore string) error {
	errs := make([]error, len(ranges))
	stats := make([]rootStats, len(ranges))
	var wg sync.WaitGroup
	slots := make(chan struct{}, max(2, runtime.GOMAXPROCS(0)/2))
	for i, r := range ranges {
		wg.Add(1)
		go func() {
			defer wg.Done()
			slots <- struct{}{}
			defer func() { <-slots }()
			d, s, err := checkRange(db, r)
			stats[i] = s
			switch {
			case err != nil:
			case slices.Contains(skip, r.Store) && r.Store != "":
				if d.Entries != 0 {
					err = fmt.Errorf("has %d entries but should be absent", d.Entries)
				}
			case copied != nil:
				want := copied[i]
				if d.Entries != want.Entries || d.sum() != want.sum() {
					err = fmt.Errorf("copy differs from its source: %d entries with digest %s, expected %d with %s",
						d.Entries, d.sum(), want.Entries, want.sum())
				}
			}
			if err != nil {
				errs[i] = fmt.Errorf("%s: %s", r.label(), err)
			}
		}()
	}
	wg.Wait()

	for i, r := range ranges {
		if s := stats[i]; r.Store != "" && !slices.Contains(skip, r.Store) && errs[i] == nil {
			fmt.Fprintf(out, "%-24s %d roots match (heights %d to %d)", r.Store, s.matched, s.first, s.last)
			if s.unlisted > 0 {
				fmt.Fprintf(out, ", %d roots not in any commit info", s.unlisted)
			}
			fmt.Fprintln(out)
		}
	}
	errs = append(errs, checkLatest(out, db, skip), checkCommitInfos(out, db, blockstore))
	return errors.Join(errs...)
}

func getLatestVersion(db *leveldb.DB) (int64, error) {
	value, err := db.Get([]byte(latestVersionKey), nil)
	if err != nil {
		return 0, fmt.Errorf("latest version: %s", err)
	}
	// This is a protobuf Int64Value: field 1, varint.
	if len(value) >= 2 && value[0] == 0x08 {
		if latest, n := binary.Uvarint(value[1:]); n > 0 {
			return int64(latest), nil
		}
	}
	return 0, fmt.Errorf("latest version: unexpected value %x", value)
}

// checkLatest guards against a DB without some store that it should have.
func checkLatest(out io.Writer, db *leveldb.DB, skip []string) error {
	latest, err := getLatestVersion(db)
	if err != nil {
		return err
	}
	info, err := getCommitInfo(db, latest)
	if err != nil {
		return fmt.Errorf("latest commit info: %s", err)
	}
	for _, s := range info.StoreInfos {
		if slices.Contains(skip, s.Name) {
			continue
		}
		prefix := []byte(storePrefix + s.Name + "/")
		hash, err := rootHashAt(db, prefix, latest)
		if err != nil {
			return fmt.Errorf("%s: root at latest height %d: %s", s.Name, latest, err)
		}
		if !bytes.Equal(hash, s.CommitId.Hash) {
			return fmt.Errorf("%s: root at latest height %d is %x, expected %x", s.Name, latest, hash, s.CommitId.Hash)
		}
	}
	fmt.Fprintf(out, "latest height %d has all of its stores\n", latest)
	return nil
}

func checkRange(db *leveldb.DB, r keyRange) (*digest, rootStats, error) {
	d := newDigest()
	var s rootStats
	roots := rootResolver{db: db, prefix: r.Start}
	it := db.NewIterator(&r.Range, &opt.ReadOptions{DontFillCache: true})
	defer it.Release()
	for it.Next() {
		k, v := it.Key(), it.Value()
		d.add(k, v)
		if r.Store == "" {
			continue
		}
		version, ok := rootVersion(k[len(r.Start):])
		if !ok {
			continue
		}
		info, err := getCommitInfo(db, version)
		if err != nil && !errors.Is(err, leveldb.ErrNotFound) {
			return nil, s, err
		}
		var want []byte
		listed := false
		if err == nil {
			want, listed = storeHash(info, r.Store)
		}
		if !listed {
			s.unlisted++
			continue
		}
		got, err := roots.hash(k[len(r.Start):], v)
		if err != nil {
			return nil, s, fmt.Errorf("root at height %d: %s", version, err)
		}
		if !bytes.Equal(got, want) {
			return nil, s, fmt.Errorf("root at height %d is %x, commit info has %x", version, got, want)
		}
		if s.matched == 0 {
			s.first = version
		}
		s.last = version
		s.matched++
	}
	return d, s, it.Error()
}

// IAVL key formats, relative to the store's prefix. See iavl's nodedb.go.
const (
	nodePrefix       = 's' // s<version><nonce>, where nonce 1 is the root
	legacyRootPrefix = 'r' // r<version>
	nodeKeyLen       = 1 + 8 + 4
	versionKeyLen    = 1 + 8
)

func rootVersion(key []byte) (int64, bool) {
	switch {
	case len(key) == nodeKeyLen && key[0] == nodePrefix && binary.BigEndian.Uint32(key[9:]) == 1:
	case len(key) == versionKeyLen && key[0] == legacyRootPrefix:
	default:
		return 0, false
	}
	return int64(binary.BigEndian.Uint64(key[1:])), true
}

func nodeKey(version int64, nonce uint32) []byte {
	key := binary.BigEndian.AppendUint64([]byte{nodePrefix}, uint64(version))
	return binary.BigEndian.AppendUint32(key, nonce)
}

// rootHashAt looks up the root hash of the store with the given prefix.
func rootHashAt(db *leveldb.DB, prefix []byte, version int64) ([]byte, error) {
	key := nodeKey(version, 1)
	value, err := db.Get(slices.Concat(prefix, key), nil)
	if errors.Is(err, leveldb.ErrNotFound) {
		key = binary.BigEndian.AppendUint64([]byte{legacyRootPrefix}, uint64(version))
		value, err = db.Get(slices.Concat(prefix, key), nil)
	}
	if err != nil {
		return nil, err
	}
	roots := rootResolver{db: db, prefix: prefix}
	return roots.hash(key, value)
}

// A rootResolver finds the hash of a root from its entry. Consecutive heights
// without changes all refer to the same node, so it remembers the last one.
type rootResolver struct {
	db       *leveldb.DB
	prefix   []byte
	lastRef  []byte
	lastHash []byte
}

func (r *rootResolver) hash(key, value []byte) ([]byte, error) {
	switch {
	case len(value) == 0:
		empty := sha256.Sum256(nil)
		return empty[:], nil
	case key[0] == legacyRootPrefix:
		return value, nil // the root's hash is also its key
	case value[0] != nodePrefix:
		return nodeHash(key, value)
	}

	// No change at this height: the value is the key of an earlier root.
	if bytes.Equal(value, r.lastRef) {
		return r.lastHash, nil
	}
	ref := slices.Clone(value)
	target := ref
	if len(ref) == versionKeyLen {
		target = binary.BigEndian.AppendUint32(slices.Clone(ref), 1)
	}
	if len(target) != nodeKeyLen {
		return nil, fmt.Errorf("invalid reference %x", ref)
	}
	node, err := r.db.Get(slices.Concat(r.prefix, target), nil)
	if errors.Is(err, leveldb.ErrNotFound) {
		// Pruning moves a root that later heights still use to nonce 0.
		target = nodeKey(int64(binary.BigEndian.Uint64(target[1:])), 0)
		node, err = r.db.Get(slices.Concat(r.prefix, target), nil)
	}
	if err != nil {
		return nil, fmt.Errorf("reference %x: %s", ref, err)
	}
	hash, err := nodeHash(target, node)
	if err != nil {
		return nil, fmt.Errorf("reference %x: %s", ref, err)
	}
	r.lastRef, r.lastHash = ref, hash
	return hash, nil
}

// nodeHash returns the hash stored in an inner node, or computes a leaf's.
// This follows MakeNode and writeHashBytes in iavl's node.go.
func nodeHash(key, value []byte) ([]byte, error) {
	height, rest, err := readVarint(value)
	if err != nil {
		return nil, err
	}
	size, rest, err := readVarint(rest)
	if err != nil {
		return nil, err
	}
	nodeKey, rest, err := readBytes(rest)
	if err != nil {
		return nil, err
	}
	content, _, err := readBytes(rest)
	if err != nil {
		return nil, err
	}
	if height > 0 {
		if len(content) != sha256.Size {
			return nil, fmt.Errorf("inner node has a hash of %d bytes", len(content))
		}
		return slices.Clone(content), nil
	}

	version := int64(binary.BigEndian.Uint64(key[1:]))
	valueHash := sha256.Sum256(content)
	buf := binary.AppendVarint(nil, height)
	buf = binary.AppendVarint(buf, size)
	buf = binary.AppendVarint(buf, version)
	buf = binary.AppendUvarint(buf, uint64(len(nodeKey)))
	buf = append(buf, nodeKey...)
	buf = binary.AppendUvarint(buf, uint64(len(valueHash)))
	buf = append(buf, valueHash[:]...)
	hash := sha256.Sum256(buf)
	return hash[:], nil
}

var errMalformedNode = errors.New("malformed node")

func readVarint(b []byte) (int64, []byte, error) {
	x, n := binary.Varint(b)
	if n <= 0 {
		return 0, nil, errMalformedNode
	}
	return x, b[n:], nil
}

func readBytes(b []byte) (value, rest []byte, err error) {
	size, n := binary.Uvarint(b)
	if n <= 0 || size > uint64(len(b)-n) {
		return nil, nil, errMalformedNode
	}
	b = b[n:]
	return b[:size], b[size:], nil
}

// checkCommitInfos decodes every commit info, and compares the app hash it
// gives to the next block's header if there is a block store.
func checkCommitInfos(out io.Writer, db *leveldb.DB, blockstore string) error {
	var blocks *leveldb.DB
	if blockstore != "" {
		var err error
		if blocks, err = openReadOnly(blockstore); err != nil {
			return err
		}
		defer blocks.Close()
	}

	var total, matched atomic.Int64
	workers := runtime.GOMAXPROCS(0)
	check := func(version int64, value []byte) error {
		info := new(storetypes.CommitInfo)
		if err := info.Unmarshal(value); err != nil {
			return fmt.Errorf("commit info %d: %s", version, err)
		}
		if info.Version != version {
			return fmt.Errorf("commit info %d is for height %d", version, info.Version)
		}
		total.Add(1)
		if blocks == nil {
			return nil
		}
		meta, err := blocks.Get(fmt.Appendf(nil, "H:%d", version+1), nil)
		if errors.Is(err, leveldb.ErrNotFound) {
			return nil
		} else if err != nil {
			return err
		}
		block := new(cmtproto.BlockMeta)
		if err := block.Unmarshal(meta); err != nil {
			return fmt.Errorf("block %d: %s", version+1, err)
		}
		if hash := info.Hash(); !bytes.Equal(hash, block.Header.AppHash) {
			return fmt.Errorf("commit info %d gives app hash %x, block %d has %x", version, hash, version+1, block.Header.AppHash)
		}
		matched.Add(1)
		return nil
	}

	type item struct {
		version int64
		value   []byte
	}
	items := make(chan item, 256)
	errs := make([]error, workers+1)
	var wg sync.WaitGroup
	for i := range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for x := range items {
				if errs[i] == nil {
					errs[i] = check(x.version, x.value)
				}
			}
		}()
	}
	first, last := int64(math.MaxInt64), int64(0)
	it := db.NewIterator(&util.Range{Start: []byte("s/0"), Limit: []byte("s/:")}, &opt.ReadOptions{DontFillCache: true})
	for it.Next() {
		version, err := strconv.ParseInt(string(it.Key()[2:]), 10, 64)
		if err != nil {
			errs[workers] = fmt.Errorf("unexpected key %q", it.Key())
			break
		}
		first, last = min(first, version), max(last, version)
		items <- item{version, slices.Clone(it.Value())}
	}
	close(items)
	wg.Wait()
	it.Release()
	if err := errors.Join(append(errs, it.Error())...); err != nil {
		return err
	}
	if total.Load() == 0 {
		return errors.New("no commit info")
	}
	fmt.Fprintf(out, "%d commit infos (heights %d to %d)", total.Load(), first, last)
	if blocks != nil {
		fmt.Fprintf(out, ", %d match a block header", matched.Load())
		if matched.Load() == 0 {
			return errors.New("the block store has no block for any commit info")
		}
	}
	fmt.Fprintln(out)
	return nil
}
