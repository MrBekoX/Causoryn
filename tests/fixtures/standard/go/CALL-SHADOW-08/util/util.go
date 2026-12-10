package util

type Helper struct{}

func New() *Helper { return &Helper{} }

func (h *Helper) New() *Helper { return h }
