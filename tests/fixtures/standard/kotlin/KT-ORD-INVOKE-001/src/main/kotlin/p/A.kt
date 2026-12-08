package p
object Adder {
  operator fun invoke(x: Int) = x
}
fun run() { Adder(1) }
