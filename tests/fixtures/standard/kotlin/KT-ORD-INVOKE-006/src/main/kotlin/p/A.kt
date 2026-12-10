package p
class Adder {
  operator fun invoke(x: Int) = x
}
fun a(x: Int) = x
fun run(a: Adder) { a(1) }
