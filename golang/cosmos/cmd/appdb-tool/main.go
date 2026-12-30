// Command appdb-tool works offline on the application.db of a stopped node.
//
// SDK pruning never visits the data of a store that is no longer mounted, so
// removing a store in an upgrade does not free any space. This tool copies the
// DB without such stores. Other stores keep their full history, and old app
// hashes stay verifiable because commit infos keep every store's root hash.
package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/syndtr/goleveldb/leveldb/util"
)

const usage = `Usage:
  appdb-tool list DB
      Show the stores in DB and their approximate size on disk, including how
      much of it is orphan records.
  appdb-tool copy [-skip STORE,...] [-latest STORE,...] [-drop-orphans]
                  [-blockstore DB] SOURCE DEST
      Copy SOURCE to DEST without the skipped stores, then check DEST.
      DEST only appears once it passed all checks. If interrupted, run the
      same command again to continue. To start over, delete DEST.partial.
      Stores given to -latest only keep their latest height. Software that
      still has these stores can run on DEST, but it cannot query any store at
      earlier heights.
      -drop-orphans leaves out records that iavl versions before v1 kept for
      pruning. This does not affect queries of any height, but DEST can no
      longer properly prune the heights from before iavl v1. Only use it for
      nodes that never prune, such as archive nodes.
  appdb-tool check [-skip STORE,...] [-blockstore DB] DB
      Check root hashes against the commit info of each height, and commit
      infos against block headers if given a block store. Skipped stores must
      be absent. Also reports stores that commit infos list but have no data.

DB paths are goleveldb directories, such as ~/.agoric/data/application.db.
The node must be stopped. No command modifies its input.
`

func main() {
	if err := run(os.Stdout, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "appdb-tool:", err)
		os.Exit(1)
	}
}

func run(out io.Writer, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("missing command\n%s", usage)
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	skipFlag := flags.String("skip", "", "comma-separated stores")
	latestFlag := flags.String("latest", "", "comma-separated stores")
	dropOrphans := flags.Bool("drop-orphans", false, "leave out orphan records")
	blockstore := flags.String("blockstore", "", "path to blockstore.db")
	if err := flags.Parse(args[1:]); err != nil {
		return fmt.Errorf("%s\n%s", err, usage)
	}
	skip, latest := split(*skipFlag), split(*latestFlag)
	if (latest != nil || *dropOrphans) && args[0] != "copy" {
		return fmt.Errorf("-latest and -drop-orphans only apply to copy\n%s", usage)
	}

	switch {
	case args[0] == "list" && flags.NArg() == 1 && flags.NFlag() == 0:
		return list(out, flags.Arg(0))
	case args[0] == "copy" && flags.NArg() == 2:
		return copyDB(out, flags.Arg(0), flags.Arg(1), copyOptions{skip: skip, latest: latest, dropOrphans: *dropOrphans, blockstore: *blockstore})
	case args[0] == "check" && flags.NArg() == 1:
		db, err := openReadOnly(flags.Arg(0))
		if err != nil {
			return err
		}
		defer db.Close()
		ranges, err := findRanges(db)
		if err != nil {
			return err
		}
		return checkDB(out, db, ranges, nil, skip, *blockstore)
	}
	return fmt.Errorf("bad arguments\n%s", usage)
}

func split(list string) []string {
	if list == "" {
		return nil
	}
	return strings.Split(list, ",")
}

func list(out io.Writer, path string) error {
	db, err := openReadOnly(path)
	if err != nil {
		return err
	}
	defer db.Close()
	ranges, err := findRanges(db)
	if err != nil {
		return err
	}
	for _, r := range ranges {
		bounded := r.Range
		if bounded.Limit == nil {
			bounded.Limit = []byte{0xff, 0xff, 0xff, 0xff}
		}
		sizes, err := db.SizeOf([]util.Range{bounded})
		if err != nil {
			return err
		}
		if size := sizes.Sum(); r.Store != "" || size > 0 {
			fmt.Fprintf(out, "%-24s %10.1f MB", r.label(), float64(size)/1e6)
			if r.Store != "" {
				orphans, err := db.SizeOf([]util.Range{orphanRange(r.Store)})
				if err != nil {
					return err
				}
				if n := orphans.Sum(); n > 0 {
					fmt.Fprintf(out, " (orphan records: %.1f MB)", float64(n)/1e6)
				}
			}
			fmt.Fprintln(out)
		}
	}
	return nil
}
