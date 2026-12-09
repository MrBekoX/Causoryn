package ports

type Store interface{ Save(string) error }
