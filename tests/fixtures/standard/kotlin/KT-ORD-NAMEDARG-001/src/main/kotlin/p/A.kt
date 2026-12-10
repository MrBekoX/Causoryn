package p
fun greet(name: String, polite: Boolean = true) {}
fun run() { greet("a"); greet("a", false) }
