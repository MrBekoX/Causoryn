package main

type Store interface{ Save(string) error }

type Disk struct{}

func (Disk) Save(string) error { return nil }

type Audited struct {
	Disk
}

func use(s Store) {}

func main() { use(Audited{}) }
