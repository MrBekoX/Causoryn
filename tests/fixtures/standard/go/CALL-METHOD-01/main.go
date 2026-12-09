package main

type Repo struct{}

func (r *Repo) FindAll() []string { return nil }

type Service struct{ repo *Repo }

func (s *Service) List() []string { return s.repo.FindAll() }

func main() {
	s := &Service{repo: &Repo{}}
	_ = s.List()
}
