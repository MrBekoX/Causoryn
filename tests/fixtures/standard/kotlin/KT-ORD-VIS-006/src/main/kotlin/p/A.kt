package p
fun report(m: String) {}
class Failure : Exception("x") {
  fun go() { report("a") }
}
