package p
class Box(val n: Int)
fun Box(s: String) = Box(s.length)
fun run() { Box("a"); Box(1) }
