package main

type Builder struct{}

func NewBuilder() *Builder { return &Builder{} }

func (b *Builder) Name(n string) *Builder { return b }

func (b *Builder) Build() string { return "" }

func main() {
	_ = NewBuilder().Name("x").Build()
}
