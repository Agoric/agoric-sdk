package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"runtime"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"
	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/opt"
	"github.com/syndtr/goleveldb/leveldb/util"

	storetypes "cosmossdk.io/store/types"
)

const (
	latestVersionKey = "s/latest"
	meterInterval    = time.Minute
)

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
	heights  heightSet // of the matched roots
}

func (s *rootStats) merge(o rootStats) {
	if s.matched == 0 || o.matched > 0 && o.first < s.first {
		s.first = o.first
	}
	s.last = max(s.last, o.last)
	s.matched += o.matched
	s.unlisted += o.unlisted
	if len(s.heights) < len(o.heights) {
		s.heights, o.heights = o.heights, s.heights
	}
	for i, word := range o.heights {
		s.heights[i] |= word
	}
}

// A heightSet has one bit per height, so a few MB for a long-lived chain.
type heightSet []uint64

func (s *heightSet) add(height int64) {
	word := int(height / 64)
	if word >= len(*s) {
		*s = append(*s, make([]uint64, word+1-len(*s))...)
	}
	(*s)[word] |= 1 << (height % 64)
}

func (s heightSet) has(height int64) bool {
	word := int(height / 64)
	return word < len(s) && s[word]&(1<<(height%64)) != 0
}

// checkDB reads the entire DB. It checks that
//   - it has the same entries as when they were copied, if given
//   - skipped stores are absent
//   - each tree root has the hash listed in the commit info of its height
//   - the latest commit info has a root for every store it lists
//   - each commit info gives the app hash of the next block header, if given a
//     block store
//
// It reports stores that commit infos list at heights without a root. That is
// not an error, since pruning removes roots but keeps commit infos.
//
// It does not check tree nodes other than the roots. There can be several
// ranges per store, see splitRanges.
func checkDB(out io.Writer, db *leveldb.DB, ranges []keyRange, copied []copiedRange, skip []string, blockstore string) error {
	errs := make([]error, len(ranges))
	stats := make([]rootStats, len(ranges))
	progress := startMeter(out, meterInterval, "checked", len(ranges))
	var wg sync.WaitGroup
	slots := make(chan struct{}, max(2, runtime.GOMAXPROCS(0)/2))
	for i, r := range ranges {
		wg.Add(1)
		go func() {
			defer wg.Done()
			slots <- struct{}{}
			defer func() { <-slots }()
			defer progress.done.Add(1)
			d, s, err := checkRange(db, r)
			stats[i] = s
			switch {
			case err != nil:
			case slices.Contains(skip, r.Store) && r.Store != "":
				if d.Entries != 0 {
					err = fmt.Errorf("has %d entries but should be absent", d.Entries)
				}
			case copied != nil && copied[i].latest > 0:
				// checkLatest makes sure that the latest root is there. If it
				// dates from an earlier height, that one has a root too.
				if d.Entries != copied[i].latest {
					err = fmt.Errorf("has %d entries, expected %d", d.Entries, copied[i].latest)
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
	progress.finish()

	roots := map[string]heightSet{}
	for start, end := 0, 0; start < len(ranges); start = end {
		store, failed := ranges[start].Store, false
		var s rootStats
		for end = start; end < len(ranges) && ranges[end].Store == store; end++ {
			s.merge(stats[end])
			failed = failed || errs[end] != nil
		}
		if store == "" {
			continue
		}
		roots[store] = s.heights
		if !slices.Contains(skip, store) && !failed {
			fmt.Fprintf(out, "%-24s %d roots match (heights %d to %d)", store, s.matched, s.first, s.last)
			if s.unlisted > 0 {
				fmt.Fprintf(out, ", %d roots not in any commit info", s.unlisted)
			}
			fmt.Fprintln(out)
		}
	}
	errs = append(errs, checkLatest(out, db, skip), checkCommitInfos(out, db, roots, skip, blockstore))
	return errors.Join(errs...)
}

// checkSource does the same checks, after reading the DB that this one was made
// from. Both must have the same entries, except for what opts leaves out.
func checkSource(out io.Writer, path string, db *leveldb.DB, opts copyOptions) error {
	source, err := openReadOnly(path)
	if err != nil {
		return err
	}
	defer source.Close()
	ranges, err := findRanges(source)
	if err != nil {
		return err
	}
	if err := checkNames(out, ranges, opts.skip); err != nil {
		return err
	}
	if ranges, err = splitRanges(path, ranges); err != nil {
		return err
	}
	expected := make([]copiedRange, len(ranges))
	errs := make([]error, len(ranges))
	progress := startMeter(out, meterInterval, "read from the source", len(ranges))
	var wg sync.WaitGroup
	slots := make(chan struct{}, max(2, runtime.GOMAXPROCS(0)/2))
	for i, r := range ranges {
		expected[i] = copiedRange{keyRange: r, digest: newDigest()}
		wg.Add(1)
		go func() {
			defer wg.Done()
			slots <- struct{}{}
			defer func() { <-slots }()
			defer progress.done.Add(1)
			for _, part := range opts.kept(r) {
				it := source.NewIterator(&part, &opt.ReadOptions{DontFillCache: true})
				for it.Next() {
					expected[i].add(it.Key(), it.Value())
				}
				it.Release()
				if err := it.Error(); err != nil {
					errs[i] = fmt.Errorf("reading %s from the source: %s", r.label(), err)
					return
				}
			}
		}()
	}
	wg.Wait()
	progress.finish()
	if err := errors.Join(errs...); err != nil {
		return err
	}
	if err := checkDB(out, db, ranges, expected, opts.skip, opts.blockstore); err != nil {
		return err
	}
	fmt.Fprintln(out, "all entries match the source")
	return nil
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
	prefix := storeRange(r.Store).Start
	roots := rootResolver{db: db, prefix: prefix}
	it := db.NewIterator(&r.Range, &opt.ReadOptions{DontFillCache: true})
	defer it.Release()
	for it.Next() {
		k, v := it.Key(), it.Value()
		d.add(k, v)
		if r.Store == "" {
			continue
		}
		version, ok := rootVersion(k[len(prefix):])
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
		got, err := roots.hash(k[len(prefix):], v)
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
		s.heights.add(version)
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
// gives to the next block's header if there is a block store. It reports which
// stores lack roots, given the heights that have one for each store.
func checkCommitInfos(out io.Writer, db *leveldb.DB, roots map[string]heightSet, skip []string, blockstore string) error {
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
	missing := make([]map[string]missingRoots, workers)
	check := func(worker int, version int64, value []byte) error {
		info := new(storetypes.CommitInfo)
		if err := info.Unmarshal(value); err != nil {
			return fmt.Errorf("commit info %d: %s", version, err)
		}
		if info.Version != version {
			return fmt.Errorf("commit info %d is for height %d", version, info.Version)
		}
		total.Add(1)
		for _, s := range info.StoreInfos {
			// Older SDK versions also list in-memory stores, without a hash.
			if len(s.CommitId.Hash) > 0 && !roots[s.Name].has(version) {
				missing[worker][s.Name] = missing[worker][s.Name].merge(missingRoots{1, version, version})
			}
		}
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
		missing[i] = map[string]missingRoots{}
		wg.Add(1)
		go func() {
			defer wg.Done()
			for x := range items {
				if errs[i] == nil {
					errs[i] = check(i, x.version, x.value)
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

	all := map[string]missingRoots{}
	for _, m := range missing {
		for name, x := range m {
			all[name] = all[name].merge(x)
		}
	}
	for _, name := range slices.Sorted(maps.Keys(all)) {
		if slices.Contains(skip, name) {
			continue
		}
		what := "no root"
		if _, found := roots[name]; !found {
			what = "no data at all"
		}
		x := all[name]
		fmt.Fprintf(out, "%-24s %s for %d listed heights (between %d and %d)\n", name, what, x.count, x.first, x.last)
	}
	return nil
}

// missingRoots counts heights whose commit info lists a store without a root.
type missingRoots struct{ count, first, last int64 }

func (a missingRoots) merge(b missingRoots) missingRoots {
	if a.count == 0 {
		return b
	}
	return missingRoots{a.count + b.count, min(a.first, b.first), max(a.last, b.last)}
}
