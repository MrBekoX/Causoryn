package p
data class P(val x: Int, val y: Int)
fun run(p: P) {
  p.copy(x = 1)
  p.component1()
}
