package main

func log(msg string) {}

func main() {
	log("outside")
	{
		log := func(msg string) {}
		log("inside")
	}
	log("after")
}
