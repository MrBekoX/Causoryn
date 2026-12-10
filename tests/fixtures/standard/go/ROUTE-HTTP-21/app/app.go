package app

import "net/http"

type Store struct{ m map[string][]byte }

func (s *Store) Put(key string, val []byte)         { s.m[key] = val }
func (s *Store) Delete(key string, recursive bool)  { delete(s.m, key) }
func (s *Store) Head(key string, depth int) []byte  { return s.m[key] }
func (s *Store) Options(key string, v ...string) {}

func Handler() http.Handler {
	s := &Store{m: map[string][]byte{}}
	s.Put("/locks/a", []byte("x"))
	s.Delete("/locks/a", true)
	_ = s.Head("/locks/a", 1)
	s.Options("/locks/a", "ttl")
	return http.NewServeMux()
}
