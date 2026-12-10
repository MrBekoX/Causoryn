package main

type Store interface{ Save(x string) error }

type Disk struct{}

func (Disk) Save(x string) error { return nil }

func persist(s Store) error { return s.Save("x") }

func main() { _ = persist(Disk{}) }
