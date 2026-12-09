package main

type Store interface{ Save(string) error }

type Disk struct{}

func (Disk) Save(string) error { return nil }

type Mem struct{}

func (*Mem) Save(string) error { return nil }

func use(s Store) {}

func main() {
	use(Disk{})
	use(&Mem{})
}
