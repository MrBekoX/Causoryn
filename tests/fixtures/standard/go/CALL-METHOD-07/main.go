package main

type Job struct{ handler func() }

type Queue struct{}

func (q *Queue) handler() {}

func (j *Job) Run() { j.handler() }

func main() {
	j := &Job{handler: func() {}}
	j.Run()
}
