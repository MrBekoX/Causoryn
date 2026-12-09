package reg

type Registry struct{}

func (r *Registry) Add(name string) {}

var Default = &Registry{}
