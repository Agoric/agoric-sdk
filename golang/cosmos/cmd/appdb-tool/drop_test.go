package main

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	dbm "github.com/cosmos/cosmos-db"
	"github.com/stretchr/testify/require"
	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/opt"
	"github.com/syndtr/goleveldb/leveldb/util"

	pruningtypes "cosmossdk.io/store/pruning/types"
)

var allStores = []string{"bank", "empty", "rare", "single", "swingset"}

// makeTables gives a DB many small tables on several levels, along with some
// entries that are only in the journal.
func makeTables(t *testing.T, path string) {
	t.Helper()
	db, err := leveldb.OpenFile(path, &opt.Options{CompactionTableSize: 4 * opt.KiB, CompactionTotalSize: 64 * opt.KiB})
	require.NoError(t, err)
	require.NoError(t, db.CompactRange(util.Range{}))
	// Keys with a different value or a deletion in a newer table.
	for round := range 3 {
		for i := range 200 {
			key := fmt.Appendf(nil, "s/k:swingset/zz%03d", i)
			if round == 2 && i%2 == 0 {
				require.NoError(t, db.Delete(key, nil))
			} else {
				require.NoError(t, db.Put(key, bytes.Repeat([]byte{byte(round), byte(i)}, 50), nil))
			}
		}
		require.NoError(t, flush(db))
	}
	for _, key := range []string{"a", "s/k:odd", "s/k:swingset/new", "zzz"} {
		require.NoError(t, db.Put([]byte(key), []byte("journal"), nil))
	}
	require.NoError(t, db.Close())
}

func hashFiles(t *testing.T, dir string) map[string][32]byte {
	t.Helper()
	files, err := os.ReadDir(dir)
	require.NoError(t, err)
	hashes := map[string][32]byte{}
	for _, f := range files {
		if f.Name() == "LOG" || f.Name() == "LOCK" {
			continue
		}
		content, err := os.ReadFile(filepath.Join(dir, f.Name()))
		require.NoError(t, err)
		hashes[f.Name()] = sha256.Sum256(content)
	}
	return hashes
}

func without(all map[string]string, ranges ...util.Range) map[string]string {
	kept := map[string]string{}
	for k, v := range all {
		if !slices.ContainsFunc(ranges, func(r util.Range) bool { return k >= string(r.Start) && k < string(r.Limit) }) {
			kept[k] = v
		}
	}
	return kept
}

func makeDropSource(t *testing.T) (dir, src string) {
	t.Helper()
	dir, _ = makeNode(t, pruningtypes.NewPruningOptions(pruningtypes.PruningNothing))
	src = filepath.Join(dir, "application.db")
	makeLegacy(t, src, "bank")
	makeTables(t, src)
	return dir, src
}

func TestDrop(t *testing.T) {
	pruning := pruningtypes.NewPruningOptions(pruningtypes.PruningNothing)
	dir, src := makeDropSource(t)
	// A stray file from a crash, with the number that goleveldb uses next.
	m, err := readManifest(src)
	require.NoError(t, err)
	stray := filepath.Join(src, fmt.Sprintf("%06d.ldb", m.nextFile))
	require.NoError(t, os.WriteFile(stray, []byte("stray"), 0o600))
	files := hashFiles(t, src)
	all := entries(t, src, "")

	require.NoError(t, os.Chmod(src, 0o700))
	dst, original := src, src+originalSuffix
	var out bytes.Buffer
	require.NoError(t, run(&out, []string{"drop", "-skip", "swingset", "-drop-orphans", src}))
	info, err := os.Stat(dst)
	require.NoError(t, err)
	require.EqualValues(t, 0o700, info.Mode().Perm())
	t.Log(out.String())
	require.Regexp(t, `dropped \d{2,} files, kept \d{2,}`, out.String())
	require.Regexp(t, `deleted [1-9]\d* entries`, out.String())
	require.Regexp(t, `all [1-9]\d* entries to keep from files that changed match`, out.String())
	require.Contains(t, out.String(), "has all of its stores")
	want := without(all, storeRange("swingset"), orphanRange("bank"))
	require.Equal(t, want, entries(t, dst, ""))
	require.Equal(t, want, entries(t, dst+frozenSuffix, ""))
	require.NoDirExists(t, dst+partialSuffix)

	checkCommand := regexp.MustCompile(`(?m)^  appdb-tool (check .*)$`).FindStringSubmatch(out.String())
	require.NotNil(t, checkCommand)

	// Neither the original nor the frozen twin change when a node uses the
	// result and rewrites its files.
	frozen := hashFiles(t, dst+frozenSuffix)
	oldDir := t.TempDir()
	require.NoError(t, os.Rename(original, filepath.Join(oldDir, "application.db")))
	old, oldKeys, oldDB := openStore(t, oldDir, pruning, allStores[:4]...)
	defer oldDB.Close()
	rs, keys, db := openStore(t, dir, pruning, allStores[:4]...)
	defer db.Close()
	for h := int64(1); h <= heights; h++ {
		was, err := old.CacheMultiStoreWithVersion(h)
		require.NoError(t, err)
		is, err := rs.CacheMultiStoreWithVersion(h)
		require.NoError(t, err)
		for _, name := range allStores[:4] {
			require.Equal(t, contents(was.GetKVStore(oldKeys[name])), contents(is.GetKVStore(keys[name])))
		}
	}
	require.Equal(t, frozen, hashFiles(t, dst+frozenSuffix))
	require.NoError(t, oldDB.Close())
	require.NoError(t, os.Rename(filepath.Join(oldDir, "application.db"), original))
	for h := range 20 {
		rs.GetCommitKVStore(keys["bank"]).Set(fmt.Appendf(nil, "k%03d", h), []byte("later"))
		rs.Commit()
	}
	require.NoError(t, db.(*dbm.GoLevelDB).DB().CompactRange(util.Range{}))
	out.Reset()
	require.NoError(t, run(&out, strings.Fields(checkCommand[1]))) // exactly as printed
	require.Contains(t, out.String(), "all entries match the source")
	require.Equal(t, frozen, hashFiles(t, dst+frozenSuffix))
	// Opening the original above replaced its manifest and journal, but tables
	// only ever get added.
	for name, hash := range hashFiles(t, original) {
		if before, ok := files[name]; ok && filepath.Ext(name) == ".ldb" && name != filepath.Base(stray) {
			require.Equal(t, before, hash, name)
		}
	}
	require.Equal(t, all, entries(t, original, ""))
}

func TestDropKeepsOriginal(t *testing.T) {
	_, src := makeDropSource(t)
	before := hashFiles(t, src)
	// The DB can be a link to somewhere else.
	link := filepath.Join(t.TempDir(), "application.db")
	require.NoError(t, os.Symlink(src, link))
	require.NoError(t, run(io.Discard, []string{"drop", "-drop-orphans", link}))
	target, err := os.Readlink(link)
	require.NoError(t, err)
	require.Equal(t, src, target)
	// Rewrite everything.
	change(t, link, func(db *leveldb.DB) {
		require.NoError(t, db.Put([]byte("m"), []byte("new"), nil))
		require.NoError(t, db.CompactRange(util.Range{}))
	})
	require.Equal(t, before, hashFiles(t, src+originalSuffix))
}

func TestExchange(t *testing.T) {
	for name, f := range map[string]func(a, b string) error{"native": exchange, "renaming": exchangeByRenaming} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
			require.NoError(t, os.MkdirAll(filepath.Join(a, "was a"), 0o755))
			require.Error(t, f(a, b))
			require.DirExists(t, filepath.Join(a, "was a"))
			require.NoError(t, os.MkdirAll(filepath.Join(b, "was b"), 0o755))
			require.NoError(t, f(a, b))
			require.DirExists(t, filepath.Join(a, "was b"))
			require.DirExists(t, filepath.Join(b, "was a"))
			files, err := os.ReadDir(dir)
			require.NoError(t, err)
			require.Len(t, files, 2)
			require.Error(t, exchangeByRenaming(filepath.Join(dir, "none"), b))
			require.DirExists(t, filepath.Join(b, "was a"))
		})
	}
}

// Tables name the filter that they were written with, but compression mangles
// the end of the name.
func TestTablesHaveFilters(t *testing.T) {
	filters := func(dir string) (with, total int) {
		tables, err := filepath.Glob(filepath.Join(dir, "*.ldb"))
		require.NoError(t, err)
		for _, path := range tables {
			content, err := os.ReadFile(path)
			require.NoError(t, err)
			if bytes.Contains(content, []byte("filter.leveldb.BuiltinBloom")) {
				with++
			}
		}
		return with, len(tables)
	}

	dir, _ := makeNode(t, pruningtypes.NewPruningOptions(pruningtypes.PruningNothing))
	src := filepath.Join(dir, "application.db")
	_, _, db := openStore(t, dir, pruningtypes.NewPruningOptions(pruningtypes.PruningNothing), allStores...)
	require.NoError(t, db.(*dbm.GoLevelDB).DB().CompactRange(util.Range{}))
	require.NoError(t, db.Close())
	require.NoError(t, run(io.Discard, []string{"copy", "-latest", "swingset", src, src + ".copy"}))
	require.NoError(t, run(io.Discard, []string{"drop", "-skip", "swingset", src}))
	for _, path := range []string{src + originalSuffix, src + ".copy", src} { // the first as written by a node
		with, total := filters(path)
		require.Positive(t, total)
		require.Equal(t, total, with, path)
	}
}

func TestDropRefuses(t *testing.T) {
	_, src := makeDropSource(t)
	require.ErrorContains(t, run(io.Discard, []string{"drop", src}), "nothing to drop")
	require.ErrorContains(t, run(io.Discard, []string{"drop", "-skip", "swingsets", src}), "not found")
	require.ErrorContains(t, run(io.Discard, []string{"drop", "-latest", "swingset", src}), "only applies")
	if os.Geteuid() != 0 {
		require.ErrorContains(t, run(io.Discard, []string{"drop", "-skip", "swingset", "/"}), "as the owner")
	}
	db, err := leveldb.OpenFile(src, nil)
	require.NoError(t, err)
	require.Error(t, run(io.Discard, []string{"drop", "-skip", "swingset", src})) // in use
	require.NoError(t, db.Close())
	for _, suffix := range []string{originalSuffix, partialSuffix, frozenSuffix} {
		require.NoDirExists(t, src+suffix)
		require.NoError(t, os.Mkdir(src+suffix, 0o755))
		require.ErrorContains(t, run(io.Discard, []string{"drop", "-skip", "swingset", src}), "already exists")
		require.NoError(t, os.Remove(src+suffix))
	}
}

// Each safeguard must notice what it is there for.
func TestDropSafeguards(t *testing.T) {
	_, src := makeDropSource(t)
	drop := []util.Range{storeRange("swingset")}
	db, err := openReadOnly(src)
	require.NoError(t, err)
	ranges, err := findRanges(db)
	require.NoError(t, err)
	require.NoError(t, db.Close())
	var keep []util.Range
	for _, r := range ranges {
		keep = append(keep, copyOptions{skip: []string{"swingset"}}.kept(r)...)
	}

	t.Run("wrong file", func(t *testing.T) {
		dst := src + ".wrong"
		_, _, err := linkDB(src, dst, append(drop, storeRange("bank")))
		require.NoError(t, err)
		require.ErrorContains(t, checkDropped(src, dst, keep), "is missing, with keys \"s/k:bank/")
	})

	checkAll := func(t *testing.T, src, dst string) (int64, error) {
		before, err := openReadOnly(src)
		require.NoError(t, err)
		defer before.Close()
		after, err := openReadOnly(dst)
		require.NoError(t, err)
		defer after.Close()
		return checkChanged(src, dst, before, after, keep)
	}

	bank, rare := string(storeRange("bank").Start), string(storeRange("rare").Start)
	all := entries(t, src, "")
	keys := slices.DeleteFunc(slices.Sorted(maps.Keys(all)), func(k string) bool { return !strings.HasPrefix(k, bank) })
	some := keys[len(keys)/2]
	for name, tc := range map[string]struct {
		key    string
		value  []byte
		differ bool
	}{
		"nothing":       {"", nil, false},
		"same value":    {some, []byte(all[some]), false},
		"missing":       {some, nil, true},
		"other value":   {some, []byte("x"), true},
		"extra":         {rare + "f\xff", []byte("x"), true},
		"not in stores": {"s/latest", []byte("x"), true},
		"dropped store": {string(storeRange("swingset").Start) + "x", []byte("x"), false},
	} {
		for _, where := range []string{"journal", "table", "compacted"} {
			t.Run(name+" in "+where, func(t *testing.T) {
				dst := filepath.Join(t.TempDir(), "db")
				_, _, err := linkDB(src, dst, nil)
				require.NoError(t, err)
				change(t, dst, func(db *leveldb.DB) {
					switch {
					case tc.key == "":
					case tc.value != nil:
						require.NoError(t, db.Put([]byte(tc.key), tc.value, nil))
					default:
						require.NoError(t, db.Delete([]byte(tc.key), nil))
					}
					switch where {
					case "table":
						require.NoError(t, flush(db))
					case "compacted":
						require.NoError(t, db.CompactRange(util.Range{}))
					}
				})
				n, err := checkAll(t, src, dst)
				if tc.differ {
					require.ErrorContains(t, err, fmt.Sprintf("entry %q differs from the original", tc.key))
					return
				}
				require.NoError(t, err)
				if name == "same value" {
					require.Positive(t, n)
				}
			})
		}
	}

	t.Run("lost journal", func(t *testing.T) {
		with, dst := filepath.Join(t.TempDir(), "with"), filepath.Join(t.TempDir(), "without")
		_, _, err := linkDB(src, with, nil)
		require.NoError(t, err)
		change(t, with, func(db *leveldb.DB) { require.NoError(t, db.Put([]byte(some), []byte("x"), nil)) })
		_, _, err = linkDB(with, dst, nil)
		require.NoError(t, err)
		logs, err := filepath.Glob(filepath.Join(dst, "*.log"))
		require.NoError(t, err)
		for _, path := range logs {
			require.NoError(t, os.Truncate(path, 0))
		}
		_, err = checkAll(t, with, dst)
		require.ErrorContains(t, err, "differs from the original")
	})

	t.Run("lost table", func(t *testing.T) {
		dst := filepath.Join(t.TempDir(), "db")
		_, _, err := linkDB(src, dst, []util.Range{storeRange("bank")})
		require.NoError(t, err)
		_, err = checkAll(t, src, dst)
		require.ErrorContains(t, err, "differs from the original")
	})
}
