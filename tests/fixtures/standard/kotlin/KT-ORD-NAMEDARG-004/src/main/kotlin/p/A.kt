package p
fun <T> id(x: T) = x
fun run() { id<Int>(1); id("a") }
