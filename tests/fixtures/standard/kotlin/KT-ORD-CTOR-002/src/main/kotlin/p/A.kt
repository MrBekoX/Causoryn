package p
class Box(val n: Int) {
  constructor() : this(0)
}
fun run() { Box(); Box(2) }
