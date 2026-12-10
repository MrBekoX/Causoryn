package p
fun greet(name: String, polite: Boolean = true) {}
fun run() { greet(polite = false, name = "a") }
