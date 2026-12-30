package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"hash"
	"os"

	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/opt"
	"github.com/syndtr/goleveldb/leveldb/util"
)

// storePrefix is what the SDK's rootmulti store puts before each store's name.
const storePrefix = "s/k:"

// A keyRange is a contiguous part of the key space: either one store, or a
// stretch of keys that belong to no store (such as commit infos).
type keyRange struct {
	Store string // empty for keys outside of any store
	util.Range
}

func (r keyRange) label() string {
	if r.Store == "" {
		return "(not in a store)"
	}
	return r.Store
}

func storeRange(name string) util.Range {
	return *util.BytesPrefix([]byte(storePrefix + name + "/"))
}

// orphanRange is where versions of iavl before v1 recorded which nodes each
// height made obsolete, as o<last version><first version><hash>. It only serves
// to prune these heights. Newer versions do not add any, and only delete them
// when pruning past the last such height, which archive nodes never do.
// See https://github.com/cosmos/iavl/issues/647
func orphanRange(store string) util.Range {
	return *util.BytesPrefix([]byte(storePrefix + store + "/o"))
}

// openReadOnly opens a DB such that corruption is reported instead of skipped.
func openReadOnly(path string) (*leveldb.DB, error) {
	if _, err := os.Stat(path); err != nil {
		return nil, err
	}
	db, err := leveldb.OpenFile(path, &opt.Options{
		ReadOnly:               true,
		ErrorIfMissing:         true,
		Strict:                 opt.StrictAll,
		Filter:                 tableFilter,
		OpenFilesCacheCapacity: 1024,
		BlockCacheCapacity:     256 * opt.MiB,
	})
	if err != nil {
		return nil, fmt.Errorf("opening %s: %s", path, err)
	}
	return db, nil
}

// findRanges splits the entire key space into stores and the gaps between them.
// The ranges are in key order and leave nothing out.
func findRanges(db *leveldb.DB) ([]keyRange, error) {
	it := db.NewIterator(util.BytesPrefix([]byte(storePrefix)), nil)
	defer it.Release()

	var ranges []keyRange
	var end []byte // where the previous range stopped
	for ok := it.First(); ok; {
		rest := it.Key()[len(storePrefix):]
		slash := bytes.IndexByte(rest, '/')
		if slash < 0 {
			// Not a store key; it stays in the surrounding gap.
			ok = it.Next()
			continue
		}
		name := string(rest[:slash])
		r := storeRange(name)
		ranges = append(ranges,
			keyRange{Range: util.Range{Start: end, Limit: r.Start}},
			keyRange{Store: name, Range: r},
		)
		end = r.Limit
		ok = it.Seek(end)
	}
	if err := it.Error(); err != nil {
		return nil, err
	}
	return append(ranges, keyRange{Range: util.Range{Start: end}}), nil
}

// A digest summarizes a sequence of entries, in order.
type digest struct {
	Entries int64
	Bytes   int64
	hash    hash.Hash
	lens    [2 * binary.MaxVarintLen64]byte
}

func newDigest() *digest { return &digest{hash: sha256.New()} }

func (d *digest) add(key, value []byte) {
	d.Entries++
	d.Bytes += int64(len(key) + len(value))
	// Lengths make the encoding unambiguous.
	n := binary.PutUvarint(d.lens[:], uint64(len(key)))
	n += binary.PutUvarint(d.lens[n:], uint64(len(value)))
	d.hash.Write(d.lens[:n])
	d.hash.Write(key)
	d.hash.Write(value)
}

func (d *digest) sum() string { return hex.EncodeToString(d.hash.Sum(nil)) }
