package types

const (
	// module name
	ModuleName = "swingset"

	// StoreKey to be used when creating the KVStore. This only has what the
	// module itself needs. It differs from the name of the store that used to
	// have a copy of the swing-store's export data as well, so that software
	// upgrades can remove that one.
	StoreKey = "swingsetstate"
)
