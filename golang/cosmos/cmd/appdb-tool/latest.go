package main

import (
	"bytes"
	"errors"
	"fmt"

	"github.com/cosmos/iavl"
	idb "github.com/cosmos/iavl/db"
	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/iterator"
	"github.com/syndtr/goleveldb/leveldb/opt"
	"github.com/syndtr/goleveldb/leveldb/util"

	"cosmossdk.io/log"
)

// copyLatest rebuilds the latest height of a store in dest, the way state-sync
// does. This recomputes the hash of every node. It returns the number of
// entries written.
func copyLatest(source, dest *leveldb.DB, name string) (int64, error) {
	version, err := getLatestVersion(source)
	if err != nil {
		return 0, err
	}
	info, err := getCommitInfo(source, version)
	if err != nil {
		return 0, err
	}
	want, ok := storeHash(info, name)
	if !ok {
		return 0, fmt.Errorf("not in the latest commit info, at height %d", version)
	}

	prefix := storeRange(name).Start
	const cacheSize = 1_000_000 // nodes
	from := iavl.NewMutableTree(prefixDB{source, prefix}, cacheSize, true, log.NewNopLogger())
	if _, err := from.LoadVersion(version); err != nil {
		return 0, err
	}
	exporter, err := from.ImmutableTree.Export()
	if err != nil {
		return 0, err
	}
	defer exporter.Close()

	to := iavl.NewMutableTree(prefixDB{dest, prefix}, 0, true, log.NewNopLogger())
	importer, err := to.Import(version)
	if err != nil {
		return 0, err
	}
	defer importer.Close()

	var entries, rootVersion int64
	for {
		node, err := exporter.Next()
		if errors.Is(err, iavl.ErrorExportDone) {
			break
		} else if err != nil {
			return 0, err
		}
		if err := importer.Add(node); err != nil {
			return 0, err
		}
		entries++
		rootVersion = node.Version // the root comes last
	}
	if err := importer.Commit(); err != nil {
		return 0, err
	}
	if rootVersion != version {
		entries++ // a reference to an earlier root, or the mark of an empty tree
	}
	// The exporter does not report read errors, but they change the hash.
	if got := to.Hash(); !bytes.Equal(got, want) {
		return 0, fmt.Errorf("root at height %d is %x, commit info has %x", version, got, want)
	}
	return entries, nil
}

// prefixDB gives iavl access to the keys of one store.
type prefixDB struct {
	db     *leveldb.DB
	prefix []byte
}

func (p prefixDB) key(k []byte) []byte { return append(p.prefix[:len(p.prefix):len(p.prefix)], k...) }

func (p prefixDB) Get(k []byte) ([]byte, error) {
	v, err := p.db.Get(p.key(k), nil)
	if errors.Is(err, leveldb.ErrNotFound) {
		return nil, nil
	}
	return v, err
}
func (p prefixDB) Has(k []byte) (bool, error) { return p.db.Has(p.key(k), nil) }
func (p prefixDB) Close() error               { return nil } // not ours to close

func (p prefixDB) Iterator(start, end []byte) (idb.Iterator, error) {
	return p.iterate(start, end, false), nil
}

func (p prefixDB) ReverseIterator(start, end []byte) (idb.Iterator, error) {
	return p.iterate(start, end, true), nil
}

func (p prefixDB) iterate(start, end []byte, reverse bool) idb.Iterator {
	r := util.Range{Start: p.key(start), Limit: util.BytesPrefix(p.prefix).Limit}
	if end != nil {
		r.Limit = p.key(end)
	}
	it := &prefixIterator{Iterator: p.db.NewIterator(&r, nil), prefix: len(p.prefix), start: start, end: end, reverse: reverse}
	if reverse {
		it.Last()
	} else {
		it.First()
	}
	return it
}

func (p prefixDB) NewBatch() idb.Batch            { return &prefixBatch{prefixDB: p} }
func (p prefixDB) NewBatchWithSize(int) idb.Batch { return p.NewBatch() }

type prefixIterator struct {
	iterator.Iterator
	prefix     int
	start, end []byte
	reverse    bool
}

func (it *prefixIterator) Domain() (start, end []byte) { return it.start, it.end }
func (it *prefixIterator) Close() error                { it.Release(); return nil }

func (it *prefixIterator) Next() {
	if it.reverse {
		it.Prev()
	} else {
		it.Iterator.Next()
	}
}

// Callers may keep these, unlike goleveldb's.
func (it *prefixIterator) Key() []byte   { return bytes.Clone(it.Iterator.Key()[it.prefix:]) }
func (it *prefixIterator) Value() []byte { return bytes.Clone(it.Iterator.Value()) }

type prefixBatch struct {
	prefixDB
	batch leveldb.Batch
	size  int
}

func (b *prefixBatch) Set(k, v []byte) error {
	b.batch.Put(b.key(k), v)
	b.size += len(k) + len(v)
	return nil
}

func (b *prefixBatch) Delete(k []byte) error {
	b.batch.Delete(b.key(k))
	b.size += len(k)
	return nil
}
func (b *prefixBatch) Write() error     { return b.db.Write(&b.batch, nil) }
func (b *prefixBatch) WriteSync() error { return b.db.Write(&b.batch, &opt.WriteOptions{Sync: true}) }

func (b *prefixBatch) GetByteSize() (int, error) { return b.size, nil }
